// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

const antMigration = `
CREATE TABLE ant_device_key (id TEXT PRIMARY KEY, public_key BLOB NOT NULL);
CREATE TABLE ant_device (
 id TEXT NOT NULL REFERENCES ant_device_key(id), user_id INTEGER NOT NULL REFERENCES users(id),
 label TEXT NOT NULL, paired_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,id)
);
CREATE INDEX ant_device_owner ON ant_device(user_id,revoked);
CREATE TABLE ant_pairing (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL,
 device_id TEXT NOT NULL DEFAULT '', public_key BLOB, label TEXT NOT NULL DEFAULT '', confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE ant_nonce (
 device_id TEXT NOT NULL REFERENCES ant_device_key(id), nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
 PRIMARY KEY(device_id,nonce)
) WITHOUT ROWID;
CREATE INDEX ant_nonce_expiry ON ant_nonce(expires_at);
CREATE TABLE ant_job (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), device_id TEXT NOT NULL,
 record_id INTEGER NOT NULL REFERENCES record(id), base_version INTEGER NOT NULL, base_fields TEXT NOT NULL, base_profile TEXT NOT NULL DEFAULT '', profile_id TEXT NOT NULL DEFAULT '',
 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, invalidated INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0,
 stage TEXT NOT NULL DEFAULT 'waiting_device', reason TEXT NOT NULL DEFAULT '',
 sync_status TEXT NOT NULL DEFAULT 'pending', import_status TEXT NOT NULL DEFAULT 'pending',
 skipped TEXT NOT NULL DEFAULT '[]', account_id INTEGER, group_id INTEGER, FOREIGN KEY(user_id,device_id) REFERENCES ant_device(user_id,id)
);
CREATE INDEX ant_job_owner_record ON ant_job(user_id,record_id,created_at DESC);
CREATE TABLE ant_profile (
 user_id INTEGER NOT NULL REFERENCES users(id), device_id TEXT NOT NULL, record_id INTEGER NOT NULL REFERENCES record(id), profile_id TEXT NOT NULL,
 PRIMARY KEY(user_id,device_id,record_id), UNIQUE(user_id,device_id,profile_id), FOREIGN KEY(user_id,device_id) REFERENCES ant_device(user_id,id)
);
CREATE TABLE ant_snapshot (
 record_id INTEGER PRIMARY KEY REFERENCES record(id), job_id TEXT NOT NULL, checked_at INTEGER NOT NULL, snapshot TEXT NOT NULL,
 last_weekly_checked_at TEXT, last_weekly_remaining REAL
);
-- Credential changes, including a change followed by a reversal, retire work from the old identity.
CREATE TRIGGER ant_record_identity AFTER UPDATE OF username,password,totp_secret,fields,deleted_at ON record
WHEN OLD.username IS NOT NEW.username OR OLD.password IS NOT NEW.password OR OLD.totp_secret IS NOT NEW.totp_secret
 OR OLD.deleted_at IS NOT NEW.deleted_at OR json_extract(OLD.fields,'$."'||(SELECT json_extract(value,'$.field_roles.email_code_url') FROM meta WHERE key='business_config')||'"')
 IS NOT json_extract(NEW.fields,'$."'||(SELECT json_extract(value,'$.field_roles.email_code_url') FROM meta WHERE key='business_config')||'"')
BEGIN
 UPDATE ant_job SET invalidated=1 WHERE record_id=NEW.id AND invalidated=0;
 DELETE FROM ant_profile WHERE record_id=NEW.id;
 DELETE FROM ant_snapshot WHERE record_id=NEW.id;
END;
CREATE TRIGGER ant_device_revoked AFTER UPDATE OF revoked ON ant_device WHEN NEW.revoked=1 BEGIN
 UPDATE ant_job SET invalidated=1 WHERE device_id=NEW.id AND user_id=NEW.user_id;
 DELETE FROM ant_profile WHERE device_id=NEW.id AND user_id=NEW.user_id;
 DELETE FROM ant_pairing WHERE device_id=NEW.id AND user_id=NEW.user_id;
END;
CREATE TRIGGER ant_email_binding AFTER UPDATE OF value ON meta WHEN NEW.key='business_config'
AND json_extract(OLD.value,'$.field_roles.email_code_url') IS NOT json_extract(NEW.value,'$.field_roles.email_code_url') BEGIN
 UPDATE ant_job SET invalidated=1 WHERE invalidated=0;
END;
CREATE TRIGGER ant_user_disabled AFTER UPDATE OF disabled,must_change_pw,pw_hash ON users
WHEN NEW.disabled=1 OR NEW.must_change_pw=1 OR OLD.pw_hash IS NOT NEW.pw_hash BEGIN
 UPDATE ant_device SET revoked=1 WHERE user_id=NEW.id AND revoked=0;
 DELETE FROM ant_pairing WHERE user_id=NEW.id;
END;
`
