// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"fmt"
	"strings"
)

// v46. Freeze this allowlist along with the migration. In particular, never
// mirror whole rows from users, sessions, device keys, tickets or login grants.
// Draft contents and desktop events are private to their authenticated owner.
var desktopJournalMigration = desktopJournalSchema46()

func desktopJournalSchema46() string {
	// Seed in dependency order. Cell values (including text containing JSON)
	// retain their SQL types so an offline replica can import them losslessly.
	objects := []struct{ table, primary, columns string }{
		{"users", "id", "id username totp_enabled disabled created_at must_change_pw"},
		{"grp", "id", "id name sort"},
		{"field_def", "id", "id name type options sort hidden archived"},
		{"meta", "key", "key value"},
		{"record", "id", "id group_id username password totp_secret fields version created_by created_at updated_by updated_at deleted_at login_status prefix logged_in refunded schedulable"},
		{"history", "id", "id record_id user_id action changes at"},
		{"record_draft", "id", "id user_id record_id base_version revision form import_text pending_import_notes updated_at deleted"},
		{"outlook_mailbox", "id", "id email source_line record_id record_version used_at"},
		{"record_api_test", "record_id", "record_id field_id status tested_at"},
		{"desktop_event", "id", "id user_id device at body"},
	}
	var schema strings.Builder
	schema.WriteString(desktopTables46)
	for _, obj := range objects {
		table, pk := obj.table, obj.primary
		owner, filter := "0", "1"
		switch table {
		case "meta":
			filter = "r.key='business_config'"
		case "record_draft", "desktop_event":
			owner = "r.user_id"
			fmt.Fprintf(&schema, `
CREATE TRIGGER desktop_%[1]s_owner BEFORE UPDATE OF user_id ON %[1]s
WHEN NEW.user_id<>OLD.user_id BEGIN
 SELECT RAISE(ABORT,'cannot transfer private history');
END;
`, table)
		}
		var cols []string
		for _, c := range strings.Fields(obj.columns) {
			cols = append(cols, "'"+c+"',r."+c)
		}

		// Re-read the row because an earlier AFTER trigger may have applied
		// a dependent change (e.g. credentials invalidate a login status).
		insert := fmt.Sprintf(`
 INSERT INTO desktop_head(kind,id,uid,owner,revision,data)
 SELECT '%[1]s',CAST(r.%[2]s AS TEXT),
        CASE WHEN c.kind='%[1]s' AND c.uid<>'' THEN c.uid ELSE lower(hex(randomblob(16))) END,
        %[3]s,1,json_object(%[4]s)
 FROM %[1]s r, desktop_context c WHERE c.id=1 AND c.quiet=0 AND %[5]s`, table, pk, owner, strings.Join(cols, ","), filter)
		schema.WriteString(insert + " ORDER BY r." + pk + ";\n")
		for _, action := range []string{"insert", "update"} {
			fmt.Fprintf(&schema, `
CREATE TRIGGER desktop_%[1]s_%[2]s AFTER %[2]s ON %[1]s BEGIN
 %[3]s AND r.%[4]s=NEW.%[4]s
 ON CONFLICT(kind,id) DO UPDATE SET revision=desktop_head.revision+1,data=excluded.data
 WHERE desktop_head.data<>excluded.data;
END;
`, table, action, insert, pk)
		}
		fmt.Fprintf(&schema, `
CREATE TRIGGER desktop_%[1]s_delete AFTER DELETE ON %[1]s
WHEN (SELECT quiet FROM desktop_context WHERE id=1)=0 BEGIN
 DELETE FROM desktop_head WHERE kind='%[1]s' AND id=CAST(OLD.%[2]s AS TEXT);
END;
`, table, pk)
	}
	return schema.String()
}

const desktopTables46 = `
CREATE TABLE desktop_identity (
 id INTEGER PRIMARY KEY CHECK(id=1),
 database_id TEXT NOT NULL,
 generation TEXT NOT NULL
);
INSERT INTO desktop_identity VALUES (1,lower(hex(randomblob(16))),lower(hex(randomblob(16))));

-- A writer can set and clear this singleton inside its own write transaction.
-- No other transaction can see the uncommitted values. Never persist overrides.
CREATE TABLE desktop_context (
 id INTEGER PRIMARY KEY CHECK(id=1),
 op TEXT NOT NULL DEFAULT '',
 actor INTEGER NOT NULL DEFAULT 0,
 device TEXT NOT NULL DEFAULT '',
 quiet INTEGER NOT NULL DEFAULT 0 CHECK(quiet IN (0,1)),
 kind TEXT NOT NULL DEFAULT '',
 uid TEXT NOT NULL DEFAULT ''
);
INSERT INTO desktop_context(id) VALUES (1);

CREATE TABLE desktop_event (
 id TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES users(id) CHECK(user_id>0),
 device TEXT NOT NULL,
 at TEXT NOT NULL,
 body TEXT NOT NULL
);

-- Reusing a local numeric primary key after physical deletion creates a
-- new UID. Soft deletes (record.deleted_at and draft.deleted) are updates.
CREATE TABLE desktop_head (
 kind TEXT NOT NULL,
 id TEXT NOT NULL,
 uid TEXT NOT NULL UNIQUE,
 owner INTEGER NOT NULL CHECK(owner>=0),
 revision INTEGER NOT NULL CHECK(revision>0),
 data TEXT NOT NULL,
 PRIMARY KEY(kind,id)
) WITHOUT ROWID;
CREATE TABLE desktop_journal (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 kind TEXT NOT NULL,
 id TEXT NOT NULL,
 uid TEXT NOT NULL,
 owner INTEGER NOT NULL,
 revision INTEGER NOT NULL,
 at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 token TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
 deleted INTEGER NOT NULL DEFAULT 0,
 full INTEGER NOT NULL,
 data TEXT NOT NULL,
 op TEXT NOT NULL,
 actor INTEGER NOT NULL,
 device TEXT NOT NULL,
 UNIQUE(uid,revision)
);
CREATE INDEX desktop_journal_snapshot ON desktop_journal(uid,revision) WHERE full=1;

CREATE TRIGGER desktop_head_insert AFTER INSERT ON desktop_head
WHEN (SELECT quiet FROM desktop_context WHERE id=1)=0 BEGIN
 INSERT INTO desktop_journal(kind,id,uid,owner,revision,full,data,op,actor,device)
 SELECT NEW.kind,NEW.id,NEW.uid,NEW.owner,NEW.revision,1,NEW.data,op,
    coalesce(nullif(actor,0),json_extract(NEW.data,'$.updated_by'),json_extract(NEW.data,'$.user_id'),0),
    coalesce(nullif(device,''),json_extract(NEW.data,'$.device'),'')
 FROM desktop_context WHERE id=1;
END;

-- Store a checkpoint every 32 versions, and after any gap (e.g. replica
-- import). Other entries carry only changed columns. A JSON null here
-- represents an SQL NULL and must survive reconstruction as a present key.
CREATE TRIGGER desktop_head_update AFTER UPDATE OF data ON desktop_head
WHEN (SELECT quiet FROM desktop_context WHERE id=1)=0 AND OLD.data<>NEW.data BEGIN
 INSERT INTO desktop_journal(kind,id,uid,owner,revision,full,data,op,actor,device)
 SELECT NEW.kind,NEW.id,NEW.uid,NEW.owner,NEW.revision,checkpoint,
    CASE WHEN checkpoint THEN NEW.data ELSE (
        SELECT json_group_object(key,value) FROM json_each(NEW.data)
        WHERE value IS NOT json_extract(OLD.data,'$.'||key)
    ) END,
    op,coalesce(nullif(actor,0),json_extract(NEW.data,'$.updated_by'),json_extract(NEW.data,'$.user_id'),0),
    coalesce(nullif(device,''),json_extract(NEW.data,'$.device'),'')
 FROM (SELECT *, (NEW.revision%32=1 OR NOT EXISTS (
        SELECT 1 FROM desktop_journal WHERE uid=NEW.uid AND revision=NEW.revision-1
    )) AS checkpoint FROM desktop_context WHERE id=1);
END;

CREATE TRIGGER desktop_head_delete AFTER DELETE ON desktop_head
WHEN (SELECT quiet FROM desktop_context WHERE id=1)=0 BEGIN
 INSERT INTO desktop_journal(kind,id,uid,owner,revision,deleted,full,data,op,actor,device)
 SELECT OLD.kind,OLD.id,OLD.uid,OLD.owner,OLD.revision+1,1,1,'null',op,actor,device
 FROM desktop_context WHERE id=1;
END;
`

const desktopReceiptMigration = `
CREATE TABLE desktop_receipt (
 user_id INTEGER NOT NULL REFERENCES users(id), device TEXT NOT NULL, op TEXT NOT NULL,
 digest BLOB NOT NULL, PRIMARY KEY(user_id,device,op)
) WITHOUT ROWID;
CREATE TABLE desktop_session (
 token_hash BLOB PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id), device TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE desktop_disabled(token_hash BLOB PRIMARY KEY, reason TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TRIGGER desktop_disable BEFORE UPDATE OF disabled ON users WHEN NEW.disabled=1 BEGIN
 INSERT OR REPLACE INTO desktop_disabled SELECT token_hash,'disabled',CAST(strftime('%s','now') AS INTEGER)+604800 FROM desktop_session WHERE user_id=NEW.id;
END;
CREATE TRIGGER desktop_revoke AFTER UPDATE OF revoked ON ant_device WHEN NEW.revoked=1 BEGIN
 INSERT OR REPLACE INTO desktop_disabled SELECT token_hash,'revoked',CAST(strftime('%s','now') AS INTEGER)+604800 FROM desktop_session WHERE user_id=NEW.user_id AND device=NEW.id;
 DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM desktop_session WHERE user_id=NEW.user_id AND device=NEW.id);
END;
`
