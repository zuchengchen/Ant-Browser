import { siteKey } from "./desktop";
import { api, ApiError, DRAFT_SESSION_EVENT, draftSession, errMsg, type DraftContent, type DraftInput, type RecordDraft } from "./api";

export interface DraftBackupStatus {
  state: "idle" | "saving" | "saved" | "error";
  updatedAt: string | null;
  error: string;
}

function snapshot(content: DraftContent, recordId: number | null, revision: number): DraftInput {
  return {
    record_id: recordId,
    base_version: content.base_version,
    form: { ...content.form, fields: { ...content.form.fields } },
    import_text: content.import_text,
    pending_import_notes: content.pending_import_notes,
    revision,
  };
}

function signature(value: DraftInput): string {
  const fields = Object.fromEntries(Object.entries(value.form.fields).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({
    record_id: value.record_id, base_version: value.base_version,
    form: { group_id: value.form.group_id, deleted: value.form.deleted, prefix: value.form.prefix, username: value.form.username, password: value.form.password, totp_secret: value.form.totp_secret, fields,
      manual_login_status: value.form.manual_login_status, api_test_receipt: value.form.api_test_receipt },
    import_text: value.import_text, pending_import_notes: value.pending_import_notes,
  });
}

/** One editor owns one draft. Secrets remain in memory until the authenticated encrypted store confirms them. */
export class DraftBackup {
  private draftId = crypto.randomUUID();
  private readonly ownerId = draftSession().userId;
  private readonly site = siteKey("");
  private latest: DraftInput | null = null;
  private latestSignature = "";
  private nextRevision = 0;
  private confirmedRevision = 0;
  private timer: number | undefined;
  private running: Promise<void> | null = null;
  private keepaliveRunning: { id: string; revision: number; task: Promise<void> } | null = null;
  private sent = new Map<number, string>();
  private disposed = false;
  private discarding = false;
  private listening = true;
  private currentStatus: DraftBackupStatus = { state: "idle", updatedAt: null, error: "" };

  constructor(
    private readonly recordId: number | null,
    private readonly notify: (status: DraftBackupStatus) => void,
    private readonly onChange: () => void = () => {},
  ) {
    window.addEventListener("beforeunload", this.beforeUnload);
    window.addEventListener("pagehide", this.pageHide);
    document.addEventListener("visibilitychange", this.visibilityChange);
    window.addEventListener("online", this.retry);
    window.addEventListener(DRAFT_SESSION_EVENT, this.retry);
  }

  get id(): string { return this.draftId; }
  get revision(): number { return this.confirmedRevision; }
  get hasPending(): boolean { return this.latest !== null && this.latest.revision > this.confirmedRevision; }
  get status(): DraftBackupStatus { return this.currentStatus; }

  update(content: DraftContent): void {
    const value = snapshot(content, this.recordId, this.nextRevision + 1);
    const encoded = signature(value);
    if (encoded === this.latestSignature) return;
    this.nextRevision = value.revision;
    this.latest = value;
    this.latestSignature = encoded;
    this.setStatus("saving");
    clearTimeout(this.timer);
    if (!this.discarding) this.timer = window.setTimeout(() => { void this.flush().catch(() => {}); }, 400);
  }

  flush(keepalive = false): Promise<void> {
    clearTimeout(this.timer);
    if (!this.hasPending || this.discarding) return Promise.resolve();
    if (keepalive) {
      const value = this.latest!;
      const previous = this.keepaliveRunning;
      if (previous && previous.id === this.draftId && previous.revision === value.revision) return previous.task;
      // An unload cannot wait for a normal fetch. The final monotonic revision is safe to send concurrently.
      const task = this.send(value, true);
      this.keepaliveRunning = { id: this.draftId, revision: value.revision, task };
      void task.finally(() => {
        if (this.keepaliveRunning?.task === task) this.keepaliveRunning = null;
      }).catch(() => {});
      return task;
    }
    if (this.running) return this.running;
    const task = (async () => {
      while (this.hasPending && !this.discarding) await this.send(this.latest!, false);
    })();
    this.running = task;
    void task.finally(() => {
      if (this.running === task) this.running = null;
    }).catch(() => {});
    return task;
  }

  async discard(): Promise<void> {
    clearTimeout(this.timer);
    this.discarding = true;
    const id = this.draftId;
    const revision = this.latest?.revision ?? 0;
    try {
      // This UUID belongs solely to this editor. A tombstone also rejects PUTs already in flight.
      await api.deleteDraft(id, undefined, this.token());
      const newer = this.latest && this.latest.revision > revision ? this.latest : null;
      this.reset(newer);
      this.onChange();
      if (this.hasPending) this.timer = window.setTimeout(() => { void this.flush().catch(() => {}); }, 0);
      else this.releaseIfDisposed();
    } catch (error) {
      this.setStatus("error", errMsg(error));
      throw error;
    } finally {
      this.discarding = false;
    }
  }

  async finishSavedRecord(source: Pick<RecordDraft, "id" | "revision"> | null): Promise<void> {
    try {
      // Keep the exact editor snapshot in history after the formal record commits.
      await this.flush();
      await this.discard();
      if (source) {
        await api.deleteDraft(source.id, source.revision, this.token());
        this.onChange();
      }
    } finally {
      this.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    if (this.hasPending) void this.flush(true).catch(() => {});
    else this.releaseIfDisposed();
  }

  private token(): string {
    const session = draftSession();
    if (this.ownerId === null || siteKey("") !== this.site || session.userId !== this.ownerId) {
      throw new Error("请使用原账号重新登录后重试草稿备份");
    }
    return session.csrf;
  }

  private async send(value: DraftInput, keepalive: boolean, canFork = true): Promise<void> {
    const id = this.draftId;
    try {
      const token = this.token();
      this.sent.set(value.revision, signature(value));
      this.setStatus("saving");
      const saved = await api.saveDraft(id, value, keepalive, token);
      if (id !== this.draftId || this.discarding) return;
      this.acknowledge(saved);
    } catch (error) {
      if (id !== this.draftId || this.discarding || this.confirmedRevision >= value.revision) return;
      if (error instanceof ApiError && error.code === "draft_conflict") {
        const current = error.body.current as RecordDraft | undefined;
        if (current && this.sent.get(current.revision) === signature(current)) {
          this.acknowledge(current);
          return;
        }
      }
      if (canFork && error instanceof ApiError && ["draft_conflict", "draft_deleted"].includes(error.code)) {
        // Preserve the other writer's backup and save this editor under a new UUID.
        this.reset(this.latest);
        await this.send(this.latest!, keepalive, false);
        return;
      }
      this.setStatus("error", errMsg(error));
      throw error;
    }
  }

  private acknowledge(saved: RecordDraft): void {
    if (saved.revision < this.confirmedRevision) return;
    this.confirmedRevision = saved.revision;
    this.currentStatus = { ...this.currentStatus, updatedAt: saved.updated_at };
    for (const revision of this.sent.keys()) if (revision < saved.revision) this.sent.delete(revision);
    this.setStatus(this.hasPending ? "saving" : "saved");
    this.onChange();
    this.releaseIfDisposed();
  }

  private reset(value: DraftInput | null): void {
    this.draftId = crypto.randomUUID();
    this.confirmedRevision = 0;
    this.nextRevision = value ? 1 : 0;
    this.latest = value ? snapshot(value, this.recordId, 1) : null;
    this.latestSignature = this.latest ? signature(this.latest) : "";
    this.sent.clear();
    this.currentStatus = { state: this.latest ? "saving" : "idle", updatedAt: null, error: "" };
    if (!this.disposed) this.notify(this.currentStatus);
  }

  private setStatus(state: DraftBackupStatus["state"], error = ""): void {
    this.currentStatus = { ...this.currentStatus, state, error };
    if (!this.disposed) this.notify(this.currentStatus);
  }

  private beforeUnload = (event: BeforeUnloadEvent): void => {
    if (!this.hasPending) return;
    void this.flush(true).catch(() => {});
    event.preventDefault();
    event.returnValue = "";
  };

  private pageHide = (): void => { if (this.hasPending) void this.flush(true).catch(() => {}); };
  private visibilityChange = (): void => { if (document.visibilityState === "hidden") this.pageHide(); };
  private retry = (): void => {
    if (draftSession().userId === this.ownerId && this.hasPending) void this.flush().catch(() => {});
  };

  private releaseIfDisposed(): void {
    if (!this.disposed || this.hasPending || !this.listening) return;
    this.listening = false;
    window.removeEventListener("beforeunload", this.beforeUnload);
    window.removeEventListener("pagehide", this.pageHide);
    document.removeEventListener("visibilitychange", this.visibilityChange);
    window.removeEventListener("online", this.retry);
    window.removeEventListener(DRAFT_SESSION_EVENT, this.retry);
  }
}
