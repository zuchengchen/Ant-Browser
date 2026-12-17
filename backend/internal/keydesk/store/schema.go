// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

// migrations are applied in order; PRAGMA user_version records how many have run.
// Never edit an existing entry once released — append a new one instead.
var migrations = []string{
	`
CREATE TABLE meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE users (
	id             INTEGER PRIMARY KEY,
	username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
	pw_hash        TEXT NOT NULL,
	totp_secret    TEXT NOT NULL DEFAULT '',
	totp_enabled   INTEGER NOT NULL DEFAULT 0,
	totp_pending   TEXT NOT NULL DEFAULT '',
	totp_last_step INTEGER NOT NULL DEFAULT 0,
	disabled       INTEGER NOT NULL DEFAULT 0,
	created_at     TEXT NOT NULL
);

CREATE TABLE sessions (
	token_hash BLOB PRIMARY KEY,
	user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	csrf       TEXT NOT NULL,
	expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE grp (
	id   INTEGER PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE field_def (
	id       INTEGER PRIMARY KEY,
	name     TEXT NOT NULL,
	type     TEXT NOT NULL,
	options  TEXT NOT NULL DEFAULT '[]',
	sort     INTEGER NOT NULL DEFAULT 0,
	hidden   INTEGER NOT NULL DEFAULT 0,
	archived INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE record (
	id          INTEGER PRIMARY KEY,
	group_id    INTEGER NOT NULL REFERENCES grp(id),
	username    TEXT NOT NULL DEFAULT '',
	password    TEXT NOT NULL DEFAULT '',
	totp_secret TEXT NOT NULL DEFAULT '',
	fields      TEXT NOT NULL DEFAULT '{}',
	version     INTEGER NOT NULL DEFAULT 1,
	created_by  INTEGER REFERENCES users(id),
	created_at  TEXT NOT NULL,
	updated_by  INTEGER REFERENCES users(id),
	updated_at  TEXT NOT NULL,
	deleted_at  TEXT
);
CREATE INDEX record_live_updated ON record(deleted_at, updated_at);
CREATE INDEX record_live_created ON record(deleted_at, created_at);
CREATE INDEX record_live_username ON record(deleted_at, username COLLATE NOCASE);
CREATE INDEX record_group ON record(group_id, deleted_at, updated_at);

CREATE TABLE history (
	id        INTEGER PRIMARY KEY,
	record_id INTEGER,
	user_id   INTEGER REFERENCES users(id),
	action    TEXT NOT NULL,
	changes   TEXT NOT NULL DEFAULT '[]',
	at        TEXT NOT NULL
);
CREATE INDEX history_record ON history(record_id, id);

-- Search: record_fts is a contentless, position-free index of encoded characters and
-- character bigrams. record_search is a narrow copy of each record's filter and
-- sort columns plus its normalized searchable text, used to confirm exact substring
-- matches, to regenerate tokens when deleting index entries, and to filter/sort search
-- hits without touching the wide record rows. Both are maintained in Go (see
-- search.go, records.go); rowid/id = record.id.
CREATE VIRTUAL TABLE record_fts USING fts5(tok, content = '', detail = none, tokenize = 'ascii');
CREATE TABLE record_search (
	id         INTEGER PRIMARY KEY,
	group_id   INTEGER NOT NULL,
	deleted    INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	username   TEXT NOT NULL,
	txt        TEXT NOT NULL
);

INSERT INTO field_def (name, type, options, sort) VALUES
	('基本情况', 'text',     '[]', 1),
	('收购渠道', 'text',     '[]', 2),
	('收购金额', 'number',   '[]', 3),
	('收购人',   'text',     '[]', 4),
	('收购时间', 'date',     '[]', 5),
	('智商情况', 'select',   '["正常","降智"]', 6),
	('备注',     'textarea', '[]', 7);

INSERT INTO grp (id, name, sort) VALUES (desk_id(), '默认分组', 1);
`,
	// 2: accounts created or reset by someone else must pick their own password on next login.
	`
ALTER TABLE users ADD COLUMN must_change_pw INTEGER NOT NULL DEFAULT 0;
`,
	// 3: track whether a record's profit has been settled, using the configurable field system.
	`
INSERT INTO field_def (name, type, options, sort)
SELECT '盈利已结算', 'select', '["是","否"]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE NOT EXISTS (SELECT 1 FROM field_def WHERE name = '盈利已结算' AND archived = 0);
`,
	// 4: stable business-field bindings and independently configured profit partners.
	`
INSERT INTO meta (key, value) VALUES ('business_config', '{"version":0,"partner_ids":[],"field_roles":{}}')
ON CONFLICT(key) DO NOTHING;
`,
	// 5: give the purchase date a stable role without changing any record's date.
	`
UPDATE meta
SET value = json_set(value, '$.field_roles.purchase_date', (
    SELECT id FROM field_def WHERE name = '收购时间' AND type = 'date' AND archived = 0 ORDER BY sort, id LIMIT 1
))
WHERE key = 'business_config'
  AND json_extract(value, '$.field_roles.purchase_date') IS NULL
  AND EXISTS (SELECT 1 FROM field_def WHERE name = '收购时间' AND type = 'date' AND archived = 0);
`,
	// 6: subscription tiers for account exports; existing record values stay intact.
	`
INSERT INTO field_def (name, type, options, sort)
SELECT CASE WHEN EXISTS (SELECT 1 FROM field_def WHERE name = '订阅' AND archived = 0) THEN '订阅档位' ELSE '订阅' END,
       'select', '["Pro 10x","Pro 20x","Pro 50x"]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE NOT EXISTS (SELECT 1 FROM field_def WHERE name IN ('订阅', '订阅档位') AND type = 'select' AND archived = 0);

UPDATE meta SET value = json_set(value, '$.field_roles.subscription', (
    SELECT id FROM field_def WHERE name IN ('订阅', '订阅档位') AND type = 'select' AND archived = 0 ORDER BY sort, id LIMIT 1
))
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.subscription') IS NULL;

UPDATE field_def SET options = json_insert(options, '$[#]', 'Pro 10x')
WHERE id = (SELECT json_extract(value, '$.field_roles.subscription') FROM meta WHERE key = 'business_config')
  AND NOT EXISTS (SELECT 1 FROM json_each(field_def.options) WHERE value = 'Pro 10x');
UPDATE field_def SET options = json_insert(options, '$[#]', 'Pro 20x')
WHERE id = (SELECT json_extract(value, '$.field_roles.subscription') FROM meta WHERE key = 'business_config')
  AND NOT EXISTS (SELECT 1 FROM json_each(field_def.options) WHERE value = 'Pro 20x');
UPDATE field_def SET options = json_insert(options, '$[#]', 'Pro 50x')
WHERE id = (SELECT json_extract(value, '$.field_roles.subscription') FROM meta WHERE key = 'business_config')
  AND NOT EXISTS (SELECT 1 FROM json_each(field_def.options) WHERE value = 'Pro 50x');
`,
	// 7: bind the existing sale dates without changing record values.
	`
UPDATE meta
SET value = json_set(value, '$.field_roles.expiry_date', (
    SELECT id FROM field_def WHERE name = '到期时间' AND type = 'date' AND archived = 0 ORDER BY sort, id LIMIT 1
))
WHERE key = 'business_config'
  AND json_extract(value, '$.field_roles.expiry_date') IS NULL
  AND EXISTS (SELECT 1 FROM field_def WHERE name = '到期时间' AND type = 'date' AND archived = 0);

UPDATE meta
SET value = json_set(value, '$.field_roles.sale_date', (
    SELECT id FROM field_def WHERE name = '出售日期' AND type = 'date' AND archived = 0 ORDER BY sort, id LIMIT 1
))
WHERE key = 'business_config'
  AND json_extract(value, '$.field_roles.sale_date') IS NULL
  AND EXISTS (SELECT 1 FROM field_def WHERE name = '出售日期' AND type = 'date' AND archived = 0);
`,
	// 8: rename subscription tiers and update their search entries in the same transaction.
	subscriptionTiersMigration,
	// 9: add Free and Plus ahead of the existing subscription options; keep record values intact.
	`
UPDATE field_def
SET options = (
    SELECT json_group_array(value) FROM (
        SELECT 'Free' AS value, -2 AS position
        UNION ALL SELECT 'Plus', -1
        UNION ALL
        SELECT value, key FROM json_each(field_def.options) WHERE value NOT IN ('Free', 'Plus')
        ORDER BY position
    )
)
WHERE type = 'select'
  AND id = (SELECT json_extract(value, '$.field_roles.subscription') FROM meta WHERE key = 'business_config');
`,
	// 10: rename the normal intelligence status in options, records, and search entries.
	intelligenceStatusMigration,
	// 11: add an optional email code URL without changing existing record values or bindings.
	`
INSERT INTO field_def (name, type, options, sort)
SELECT CASE WHEN EXISTS (SELECT 1 FROM field_def WHERE name = '邮箱接码' AND archived = 0) THEN '邮箱接码网址' ELSE '邮箱接码' END,
       'text', '[]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.email_code_url') FROM meta WHERE key = 'business_config') IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM field_def f
      WHERE f.name IN ('邮箱接码', '邮箱接码网址') AND f.type = 'text' AND f.archived = 0
        AND NOT EXISTS (
            SELECT 1 FROM meta m, json_each(m.value, '$.field_roles') r
            WHERE m.key = 'business_config' AND r.value = f.id
        )
  );

UPDATE meta SET value = json_set(value, '$.field_roles.email_code_url', (
    SELECT f.id FROM field_def f
    WHERE f.name IN ('邮箱接码', '邮箱接码网址') AND f.type = 'text' AND f.archived = 0
      AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
    ORDER BY f.sort, f.id LIMIT 1
))
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.email_code_url') IS NULL;
`,
	// 12: bind existing notes without changing records or reviving archived fields.
	`
UPDATE meta SET value = json_set(value, '$.field_roles.notes', (
    SELECT f.id FROM field_def f
    WHERE (f.id = 7 OR f.name = '备注') AND f.type = 'textarea' AND f.archived = 0
      AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
    ORDER BY CASE WHEN f.id = 7 THEN 0 ELSE 1 END, f.sort, f.id LIMIT 1
))
WHERE key = 'business_config'
  AND json_extract(value, '$.field_roles.notes') IS NULL
  AND EXISTS (
      SELECT 1 FROM field_def f
      WHERE (f.id = 7 OR f.name = '备注') AND f.type = 'textarea' AND f.archived = 0
        AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
  );
`,
	// 13: private editor drafts are independent from formal records and their audit history.
	`
CREATE TABLE record_draft (
    id                   TEXT PRIMARY KEY,
    user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    record_id            INTEGER,
    base_version         INTEGER,
    revision             INTEGER NOT NULL,
    form                 TEXT NOT NULL,
    import_text          TEXT NOT NULL DEFAULT '',
    pending_import_notes TEXT,
    updated_at           TEXT NOT NULL,
    deleted              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX record_draft_user_updated ON record_draft(user_id, deleted, updated_at DESC, id);
`,
	// 14: keep API credentials separate from the official_key monetary field.
	`
INSERT INTO field_def (name, type, options, sort)
SELECT 'API', 'secret', '[]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.official_api_key') FROM meta WHERE key = 'business_config') IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM field_def f
      WHERE f.name IN ('API', '官key API', '官API') AND f.type = 'secret' AND f.archived = 0
        AND NOT EXISTS (
            SELECT 1 FROM meta m, json_each(m.value, '$.field_roles') r
            WHERE m.key = 'business_config' AND r.value = f.id
        )
  );

UPDATE meta SET value = json_set(value, '$.field_roles.official_api_key', (
    SELECT f.id FROM field_def f
    WHERE f.name IN ('API', '官key API', '官API') AND f.type = 'secret' AND f.archived = 0
      AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
    ORDER BY f.sort, f.id LIMIT 1
))
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.official_api_key') IS NULL;
`,
	// 15: stable official-key refresh status; missing historical values mean no.
	`
INSERT INTO field_def (id, name, type, options, sort)
VALUES (desk_id(), 'key是否已刷', 'select', '["否","是"]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def));
UPDATE meta SET value = json_set(value, '$.field_roles.key_refreshed', last_insert_rowid())
WHERE key = 'business_config';
`,
	// 16: purchase region is optional free text; reuse an unbound active field when available.
	`
INSERT INTO field_def (name, type, options, sort)
SELECT '购买区', 'text', '[]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.purchase_region') FROM meta WHERE key = 'business_config') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM field_def f WHERE f.name = '购买区' AND f.type = 'text' AND f.archived = 0
    AND NOT EXISTS (SELECT 1 FROM meta m, json_each(m.value, '$.field_roles') r WHERE m.key = 'business_config' AND r.value = f.id)
  );
UPDATE meta SET value = json_set(value, '$.field_roles.purchase_region', (
  SELECT f.id FROM field_def f WHERE f.name = '购买区' AND f.type = 'text' AND f.archived = 0
  AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
  ORDER BY f.sort, f.id LIMIT 1
)) WHERE key = 'business_config' AND json_extract(value, '$.field_roles.purchase_region') IS NULL;
`,
	// 17: optional amount actually refreshed, distinct from official_key.
	`
INSERT INTO field_def (id, name, type, options, sort)
VALUES (desk_id(), '已刷金额', 'number', '[]', (SELECT coalesce(max(sort), 0) + 1 FROM field_def));
UPDATE meta SET value = json_set(value, '$.field_roles.key_refreshed_amount', last_insert_rowid())
WHERE key = 'business_config';
`,
	// 18: authenticated desktop pairing, record-bound jobs and verified account snapshots.
	antMigration,
	// 19: upgrade early v18 builds that had not persisted the last successful weekly reading.
	antWeeklyHistoryMigration,
	antInstanceMigration,
	antInstanceOpenMigration,
	// 22: latest API test for each saved credential, independent of record edits.
	`
CREATE TABLE record_api_test (
    record_id INTEGER PRIMARY KEY REFERENCES record(id) ON DELETE CASCADE,
    field_id  INTEGER NOT NULL REFERENCES field_def(id),
    status    TEXT NOT NULL,
    tested_at TEXT NOT NULL
);
CREATE TRIGGER record_api_key_changed AFTER UPDATE OF fields ON record BEGIN
    DELETE FROM record_api_test WHERE record_id = NEW.id
      AND json_extract(OLD.fields, '$."' || field_id || '"') IS NOT json_extract(NEW.fields, '$."' || field_id || '"');
END;
CREATE TRIGGER record_api_role_changed AFTER UPDATE OF value ON meta
WHEN NEW.key = 'business_config' AND json_extract(OLD.value, '$.field_roles.official_api_key')
                                  IS NOT json_extract(NEW.value, '$.field_roles.official_api_key')
BEGIN
    DELETE FROM record_api_test;
END;
`,
	// 23: bind existing counterparty fields for the editor, preserving their IDs and values.
	`
WITH roles(role, name) AS (VALUES ('purchase_seller', '卖家'), ('sale_buyer', '买家')),
matches AS (
    SELECT roles.role, (
        SELECT f.id FROM field_def f
        WHERE f.name = roles.name AND f.archived = 0
          AND f.type IN ('text', 'textarea', 'select', 'number', 'secret')
          AND NOT EXISTS (SELECT 1 FROM json_each(config.value, '$.field_roles') r WHERE r.value = f.id)
        ORDER BY f.sort, f.id LIMIT 1
    ) AS id
    FROM roles, meta config
    WHERE config.key = 'business_config' AND json_extract(config.value, '$.field_roles.' || roles.role) IS NULL
)
UPDATE meta SET value = json_patch(value, json_object('field_roles', json((
    SELECT json_group_object(role, id) FROM matches WHERE id IS NOT NULL
))))
WHERE key = 'business_config' AND EXISTS (SELECT 1 FROM matches WHERE id IS NOT NULL);
`,
	// 24: keep the original settlement on account sales and add independent API profit and settlement.
	splitProfitMigration,
	// 25: live desktop observations are independent of completed open requests.
	`CREATE TABLE ant_instance_runtime (
		ticket TEXT PRIMARY KEY REFERENCES ant_instance_open_ticket(id) ON DELETE CASCADE,
		state TEXT NOT NULL CHECK (state IN ('open','closed','unknown')),
		sample_ms INTEGER NOT NULL
	) WITHOUT ROWID;`,
	// 26: a companion can report status for one user's device without its paired private key.
	`CREATE TABLE ant_runtime_monitor (
		user_id INTEGER NOT NULL, device_id TEXT NOT NULL, token_hash BLOB NOT NULL UNIQUE,
		PRIMARY KEY(user_id,device_id), FOREIGN KEY(user_id,device_id) REFERENCES ant_device(user_id,id)
	) WITHOUT ROWID;
	CREATE TRIGGER ant_runtime_monitor_revoked AFTER UPDATE OF revoked ON ant_device WHEN NEW.revoked=1
	BEGIN DELETE FROM ant_runtime_monitor WHERE user_id=NEW.user_id AND device_id=NEW.id; END;
	CREATE INDEX ant_runtime_open_device ON ant_instance_open_ticket(device_id) WHERE status='opened';`,
	// 27: separate, single-record login grants for individual GPT plugin instances.
	gptPluginMigration,
	// 28: opt-in credential delivery and its independent desktop receipt.
	antOpenCredentialsMigration,
	// 29: provide missing quota, expiry, points and reset-card fields on new and existing installations.
	sub2APIFieldsMigration,
	// 30: results of interactive GPT sign-ins with the current saved credentials.
	loginVerificationMigration,
	// 31: tie a receipt started in web-session mode to the logged-in session.
	loginSessionMigration,
	// 32: remove the sold-group restriction from login receipts.
	`DROP TRIGGER login_record_sold;`,
	// 33: add an optional payment card number, reusing only compatible secret fields.
	`
INSERT INTO field_def (name, type, sort)
SELECT CASE WHEN EXISTS (SELECT 1 FROM field_def WHERE name = '支付卡号' AND archived = 0)
            THEN '支付卡号（敏感）' ELSE '支付卡号' END,
       'secret', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.payment_card_number') FROM meta WHERE key = 'business_config') IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM field_def f
      WHERE f.name IN ('支付卡号', '支付卡号（敏感）') AND f.type = 'secret' AND f.archived = 0
        AND NOT EXISTS (
            SELECT 1 FROM meta m, json_each(m.value, '$.field_roles') r
            WHERE m.key = 'business_config' AND r.value = f.id
        )
  );

UPDATE meta SET value = json_set(value, '$.field_roles.payment_card_number', (
    SELECT f.id FROM field_def f
    WHERE f.name IN ('支付卡号', '支付卡号（敏感）') AND f.type = 'secret' AND f.archived = 0
      AND NOT EXISTS (SELECT 1 FROM json_each(meta.value, '$.field_roles') r WHERE r.value = f.id)
    ORDER BY f.sort, f.id LIMIT 1
))
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.payment_card_number') IS NULL;
`,
	// 34: separate the legacy manual-review label from credential usernames.
	recordPrefixMigration,
	// 35: add a separate billing section with no prefilled values.
	billingFieldsMigration,
	// 36: let the charged amount hold a currency or other free-form text.
	billingChargedTextMigration,
	// 37: add a separate, optional Outlook password without changing existing records.
	`
INSERT INTO field_def (name, type, sort)
SELECT CASE WHEN EXISTS (SELECT 1 FROM field_def WHERE name = 'Outlook密码' COLLATE NOCASE AND archived = 0)
            THEN 'Outlook密码（敏感）' ELSE 'Outlook密码' END,
       'secret', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.outlook_password') FROM meta WHERE key = 'business_config') IS NULL;

UPDATE meta SET value = json_set(value, '$.field_roles.outlook_password', last_insert_rowid())
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.outlook_password') IS NULL;
`,
	// 38: opt-in handoff from the web page to the desktop's GPT login.
	antGPTLoginMigration,
	// 39: look up exact email duplicates across live and deleted records without a table scan.
	`CREATE INDEX record_username_lookup ON record(username COLLATE NOCASE);`,
	// 40: add the deleted group name to the search index of archived records.
	deletedGroupSearchMigration,
	// 41: keep Outlook mailbox inventory and its one-time assignments in the encrypted database.
	`
CREATE TABLE outlook_mailbox (
    id             INTEGER PRIMARY KEY,
    email          TEXT NOT NULL COLLATE NOCASE UNIQUE,
    source_line    TEXT NOT NULL,
    record_id      INTEGER UNIQUE REFERENCES record(id) ON DELETE SET NULL,
    record_version INTEGER,
    used_at        TEXT,
    CHECK (record_id IS NULL OR (record_version IS NOT NULL AND used_at IS NOT NULL))
);
CREATE INDEX outlook_mailbox_available ON outlook_mailbox(id) WHERE used_at IS NULL;
`,
	// 42: keep the manually selected login flag independently of credential verification.
	recordLoggedInMigration,
	// 43: record the manually selected refund status.
	recordRefundedMigration,
	// 44: store raw mailbox credentials separately without repurposing custom fields.
	`
INSERT INTO field_def (name, type, sort)
SELECT CASE WHEN EXISTS (SELECT 1 FROM field_def WHERE name = '原始信息' AND archived = 0)
            THEN '原始信息（敏感）' ELSE '原始信息' END,
       'secret', (SELECT coalesce(max(sort), 0) + 1 FROM field_def)
WHERE (SELECT json_extract(value, '$.field_roles.raw_info') FROM meta WHERE key = 'business_config') IS NULL;

UPDATE meta SET value = json_set(value, '$.field_roles.raw_info', last_insert_rowid())
WHERE key = 'business_config' AND json_extract(value, '$.field_roles.raw_info') IS NULL;
`,
	// 45: NULL means that this email's scheduling switch has not been synchronized yet.
	recordSchedulableMigration,
	// 46: transactionally journal desktop-visible business data.
	desktopJournalMigration,
	// 47: authenticated desktop sessions and exact replay receipts.
	desktopReceiptMigration,
	// 48: allow 未知 on the intelligence field. New databases bind roles after migrations.
	`
-- An interrupted desktop edit must not enqueue this schema change as a local edit.
UPDATE desktop_context SET op='', actor=0, device='', quiet=0, kind='', uid='' WHERE id=1;

UPDATE field_def SET options = json_insert(options, '$[#]', '未知')
WHERE type = 'select' AND id = (
    SELECT coalesce(json_extract(value, '$.field_roles.intelligence'),
        CASE WHEN json_extract(value, '$.version') = 0 THEN (
            SELECT id FROM field_def WHERE name = '智商情况' AND type = 'select' AND archived = 0
            ORDER BY sort, id LIMIT 1
        ) END)
    FROM meta WHERE key = 'business_config'
)
AND NOT EXISTS (SELECT 1 FROM json_each(field_def.options) WHERE value = '未知');
`,
	// 49: mark ChatGPT authenticator seeds that OpenAI rejected, locally only.
	antTotpInvalidMigration,
}

const recordLoggedInMigration = `ALTER TABLE record ADD COLUMN logged_in INTEGER NOT NULL DEFAULT 0 CHECK (logged_in IN (0, 1));`
const recordRefundedMigration = `ALTER TABLE record ADD COLUMN refunded INTEGER NOT NULL DEFAULT 0 CHECK (refunded IN (0, 1));`
const recordSchedulableMigration = `
ALTER TABLE record ADD COLUMN schedulable INTEGER CHECK (schedulable IN (0, 1));
CREATE TRIGGER record_schedule_email_changed AFTER UPDATE OF username ON record
WHEN OLD.schedulable IS NOT NULL AND trim(OLD.username) <> trim(NEW.username) COLLATE NOCASE BEGIN
    UPDATE record SET schedulable=NULL WHERE id=NEW.id;
END;
`
