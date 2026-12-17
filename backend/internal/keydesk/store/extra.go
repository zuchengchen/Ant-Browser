// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
)

const antInstanceMigration = `
CREATE TABLE ant_instance_ticket (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
 record_id INTEGER NOT NULL REFERENCES record(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '', profile_id TEXT NOT NULL DEFAULT '',
 FOREIGN KEY(user_id,device_id) REFERENCES ant_device(user_id,id)
);
CREATE INDEX ant_instance_scope ON ant_instance_ticket(user_id,device_id,record_id);
CREATE TRIGGER ant_instance_record_changed AFTER UPDATE OF username,group_id,deleted_at ON record
 WHEN OLD.username IS NOT NEW.username OR OLD.group_id IS NOT NEW.group_id OR OLD.deleted_at IS NOT NEW.deleted_at
 BEGIN UPDATE ant_instance_ticket SET status='invalidated',reason='' WHERE record_id=OLD.id; END;
CREATE TRIGGER ant_instance_group_renamed AFTER UPDATE OF name ON grp WHEN OLD.name IS NOT NEW.name
 BEGIN UPDATE ant_instance_ticket SET status='invalidated',reason='' WHERE record_id IN (SELECT id FROM record WHERE group_id=OLD.id); END;
CREATE TRIGGER ant_instance_device_revoked AFTER UPDATE OF revoked ON ant_device WHEN NEW.revoked=1
 BEGIN UPDATE ant_instance_ticket SET status='invalidated',reason='' WHERE user_id=NEW.user_id AND device_id=NEW.id; END;
`
const antInstanceOpenMigration = `
CREATE TABLE ant_instance_open_ticket (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_id TEXT NOT NULL,
 record_id INTEGER NOT NULL REFERENCES record(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '', profile_id TEXT NOT NULL DEFAULT '',
 FOREIGN KEY(user_id,device_id) REFERENCES ant_device(user_id,id)
);
CREATE INDEX ant_instance_open_scope ON ant_instance_open_ticket(user_id,device_id,record_id);
CREATE TRIGGER ant_instance_open_record_changed AFTER UPDATE OF username,group_id,deleted_at ON record
 WHEN OLD.username IS NOT NEW.username OR OLD.group_id IS NOT NEW.group_id OR OLD.deleted_at IS NOT NEW.deleted_at
 BEGIN UPDATE ant_instance_open_ticket SET status='invalidated',reason='' WHERE record_id=OLD.id; END;
CREATE TRIGGER ant_instance_open_group_renamed AFTER UPDATE OF name ON grp WHEN OLD.name IS NOT NEW.name
 BEGIN UPDATE ant_instance_open_ticket SET status='invalidated',reason='' WHERE record_id IN (SELECT id FROM record WHERE group_id=OLD.id); END;
CREATE TRIGGER ant_instance_open_device_revoked AFTER UPDATE OF revoked ON ant_device WHEN NEW.revoked=1
 BEGIN UPDATE ant_instance_open_ticket SET status='invalidated',reason='' WHERE user_id=NEW.user_id AND device_id=NEW.id; END;
`
const antGPTLoginMigration = `
ALTER TABLE ant_instance_open_ticket
ADD COLUMN gpt_login TEXT NOT NULL DEFAULT '' CHECK (gpt_login IN ('','requested','started','failed'));
`
const antOpenCredentialsMigration = `
ALTER TABLE ant_instance_open_ticket ADD COLUMN credential_sync INTEGER NOT NULL DEFAULT 0 CHECK (credential_sync IN (0,1));
ALTER TABLE ant_instance_open_ticket ADD COLUMN credential_status TEXT NOT NULL DEFAULT '' CHECK (credential_status IN ('','synced','failed'));
CREATE TRIGGER ant_open_credential_changed AFTER UPDATE OF password,totp_secret ON record
WHEN OLD.password IS NOT NEW.password OR OLD.totp_secret IS NOT NEW.totp_secret BEGIN
    UPDATE ant_instance_open_ticket SET status='invalidated'
    WHERE record_id=NEW.id AND credential_sync=1 AND status='claimed' AND profile_id<>'';
END;`
const gptPluginMigration = `
CREATE TABLE gpt_plugin_grant (
	id TEXT PRIMARY KEY, public_key BLOB NOT NULL CHECK(length(public_key)=65),
	user_id INTEGER NOT NULL REFERENCES users(id), record_id INTEGER REFERENCES record(id) ON DELETE SET NULL,
	created_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','invalidated','revoked'))
) WITHOUT ROWID;
CREATE INDEX gpt_plugin_owner_record ON gpt_plugin_grant(user_id,record_id,state);
CREATE INDEX gpt_plugin_record ON gpt_plugin_grant(record_id) WHERE state='active';
CREATE TABLE gpt_plugin_nonce (
	key_id TEXT NOT NULL REFERENCES gpt_plugin_grant(id), nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
	PRIMARY KEY(key_id,nonce)
) WITHOUT ROWID;
CREATE INDEX gpt_plugin_nonce_expiry ON gpt_plugin_nonce(expires_at);
CREATE TRIGGER gpt_plugin_record_identity AFTER UPDATE OF username,deleted_at ON record
WHEN OLD.username IS NOT NEW.username OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
	UPDATE gpt_plugin_grant SET state='invalidated' WHERE record_id=NEW.id AND state='active';
END;
CREATE TRIGGER gpt_plugin_user_changed AFTER UPDATE OF disabled,must_change_pw,pw_hash ON users
WHEN NEW.disabled=1 OR NEW.must_change_pw=1 OR OLD.pw_hash IS NOT NEW.pw_hash BEGIN
	UPDATE gpt_plugin_grant SET state='invalidated' WHERE user_id=NEW.id AND state='active';
END;`
const loginSessionMigration = `
PRAGMA legacy_alter_table=ON;
CREATE TABLE record_login_attempt_next (
    record_id INTEGER PRIMARY KEY REFERENCES record(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE, expires_at INTEGER NOT NULL,
    open_ticket TEXT REFERENCES ant_instance_open_ticket(id) ON DELETE CASCADE,
    plugin_id TEXT REFERENCES gpt_plugin_grant(id) ON DELETE CASCADE,
    session_hash BLOB REFERENCES sessions(token_hash) ON DELETE CASCADE,
    result TEXT NOT NULL DEFAULT '' CHECK(result IN ('','success','rejected')),
    CHECK((open_ticket IS NOT NULL)+(plugin_id IS NOT NULL)+(session_hash IS NOT NULL)=1)
);
INSERT INTO record_login_attempt_next(record_id,token_hash,expires_at,open_ticket,plugin_id,result)
    SELECT record_id,token_hash,expires_at,open_ticket,plugin_id,result FROM record_login_attempt;
DROP TABLE record_login_attempt;
ALTER TABLE record_login_attempt_next RENAME TO record_login_attempt;
PRAGMA legacy_alter_table=OFF;
`
const loginVerificationMigration = `
ALTER TABLE record ADD COLUMN login_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK(login_status IN ('unverified','success','rejected'));
ALTER TABLE ant_instance_open_ticket ADD COLUMN login_credentials_current INTEGER NOT NULL DEFAULT 0;
CREATE TABLE record_login_attempt (
    record_id INTEGER PRIMARY KEY REFERENCES record(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE, expires_at INTEGER NOT NULL,
    open_ticket TEXT REFERENCES ant_instance_open_ticket(id) ON DELETE CASCADE,
    plugin_id TEXT REFERENCES gpt_plugin_grant(id) ON DELETE CASCADE,
    result TEXT NOT NULL DEFAULT '' CHECK(result IN ('','success','rejected')),
    CHECK((open_ticket IS NULL) <> (plugin_id IS NULL))
);
CREATE TRIGGER login_credentials_changed AFTER UPDATE OF username,password,totp_secret,deleted_at ON record
WHEN OLD.username IS NOT NEW.username OR OLD.password IS NOT NEW.password
  OR OLD.totp_secret IS NOT NEW.totp_secret OR OLD.deleted_at IS NOT NEW.deleted_at BEGIN
    UPDATE record SET login_status='unverified' WHERE id=NEW.id AND login_status<>'unverified';
    UPDATE ant_instance_open_ticket SET login_credentials_current=0 WHERE record_id=NEW.id AND login_credentials_current=1;
    DELETE FROM record_login_attempt WHERE record_id=NEW.id;
END;
CREATE TRIGGER login_record_sold AFTER UPDATE OF group_id ON record
WHEN OLD.group_id<>NEW.group_id AND (SELECT name FROM grp WHERE id=NEW.group_id)='已出售' BEGIN
    DELETE FROM record_login_attempt WHERE record_id=NEW.id;
END;
CREATE TRIGGER login_plugin_invalidated AFTER UPDATE OF state,record_id ON gpt_plugin_grant
WHEN NEW.state<>'active' OR OLD.record_id IS NOT NEW.record_id BEGIN
    DELETE FROM record_login_attempt WHERE record_id=OLD.record_id AND plugin_id=OLD.id;
END;
CREATE TRIGGER login_open_invalidated AFTER UPDATE OF status ON ant_instance_open_ticket
WHEN NEW.status='invalidated' BEGIN
    DELETE FROM record_login_attempt WHERE record_id=NEW.record_id AND open_ticket=NEW.id;
END;
CREATE TRIGGER login_open_replaced AFTER INSERT ON ant_instance_open_ticket BEGIN
    DELETE FROM record_login_attempt WHERE record_id=NEW.record_id AND open_ticket IN
        (SELECT id FROM ant_instance_open_ticket WHERE user_id=NEW.user_id AND device_id=NEW.device_id AND record_id=NEW.record_id);
END;
`

func loginStatusHistory(changes []Change, old, current string) []Change {
	if old == current {
		return changes
	}
	return append(changes, Change{Field: "login_status", Label: "能否登录", Old: old, New: current})
}

// Apply an explicit selection after any credential-change trigger has run.
func setManualLoginStatus(ctx context.Context, tx *sql.Tx, id int64, status *string) error {
	if status == nil {
		return nil
	}
	if *status != "unverified" && *status != "success" && *status != "rejected" {
		return invalid("能否登录的选项无效")
	}
	if _, err := tx.ExecContext(ctx, "UPDATE record SET login_status=? WHERE id=?", *status, id); err != nil {
		return err
	}
	// Completed receipts can still be acknowledged without changing the record.
	_, err := tx.ExecContext(ctx, "DELETE FROM record_login_attempt WHERE record_id=? AND result=''", id)
	return err
}

const antTotpInvalidMigration = `
CREATE TABLE ant_totp_invalid (
    record_id INTEGER PRIMARY KEY REFERENCES record(id) ON DELETE CASCADE,
    marked_at TEXT NOT NULL
);
CREATE TRIGGER ant_totp_invalid_cleared AFTER UPDATE OF totp_secret ON record
WHEN OLD.totp_secret IS NOT NEW.totp_secret BEGIN
    DELETE FROM ant_totp_invalid WHERE record_id=NEW.id;
END;
`

const sub2APIFieldsMigration = "-- v29: default fields for GPT OAuth account information"

var infoRoles = []string{"subscription", "quota", "expiry_date", "points", "reset_cards", "intelligence"}

func migrateSub2APIFields(ctx context.Context, tx *sql.Tx) error {
	c, err := readBusiness(ctx, tx)
	if err != nil {
		return err
	}
	roles := []string{"quota", "expiry_date", "points", "reset_cards"}
	for _, role := range fieldRoles {
		if !contains(roles, role.Key) || c.FieldRoles[role.Key] != 0 {
			continue
		}
		// Leave deliberately archived or unbound fields for the operator to configure.
		res, err := tx.ExecContext(ctx, `INSERT INTO field_def(name,type,sort)
			SELECT ?,?,(SELECT coalesce(max(sort),0)+1 FROM field_def)
			WHERE NOT EXISTS (SELECT 1 FROM field_def WHERE name=?)`, role.Label, role.Types[0], role.Label)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 1 {
			if c.FieldRoles[role.Key], err = res.LastInsertId(); err != nil {
				return err
			}
		}
	}
	return saveBusiness(ctx, tx, c)
}

func schedulingChange(old, current sql.NullBool) Change {
	before, _ := old.Value()
	after, _ := current.Value()
	return Change{Field: "schedulable", Label: "调度", Old: before, New: after}
}

// Serialize identity edits with the bounded Sub2API operation. Only record a
// confirmed value, even if the caller disconnects just after the remote commit.
