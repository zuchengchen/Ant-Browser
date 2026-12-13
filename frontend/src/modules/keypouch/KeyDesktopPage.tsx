import { watchActivity } from "../keypouch/desktop";
import { useEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "react-router-dom";
import { waitForAppReady } from "../../utils/appReady";
import { hasKeyEditor, preserveKeyEditor } from "./leave";
import { mountKey } from "./main";

export function KeyDesktopPage() {
  useEffect(watchActivity, []);
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const navigate = useNavigate();
  const blocker = useBlocker(hasKeyEditor);

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    let active = true;
    void preserveKeyEditor().then((saved) => {
      if (active) saved ? blocker.proceed() : blocker.reset();
    });
    return () => { active = false; };
  }, [blocker]);

  useEffect(() => {
    let active = true;
    let unmount: (() => void) | undefined;
    void waitForAppReady().then(() => {
      if (active && host.current) unmount = mountKey(host.current, navigate);
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      unmount?.();
    };
  }, [navigate, attempt]);

  return (
    <div className="key-desktop min-h-0 flex-1 overflow-auto">
      {failed ? (
        <div className="login" role="alert">
          <h1>KeyPouch 加载失败</h1>
          <button className="primary" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>重试</button>
        </div>
      ) : <div ref={host} className="key-host" />}
    </div>
  );
}
