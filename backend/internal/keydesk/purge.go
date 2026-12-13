package keydesk

import (
	"database/sql"
	"strings"

	"ant-chrome/backend/internal/keydesk/store"
)

// Commit the obligation with the cursor. Another replica can still be
// editing this draft. Never silently discard that edit or its evidence.
func (v *vault) receiveDraftPurge(tx *sql.Tx, uid string) error {
	var tomb string
	if err := tx.QueryRow(`SELECT data FROM desk_remote WHERE kind='record_draft' AND uid=?
 AND json_extract(data,'$.deleted')=1 AND json_extract(data,'$.user_id')=?`, uid, v.user.ID).Scan(&tomb); err != nil {
		return err
	}
	if _, err := tx.Exec(setKV, "purge:"+uid, tomb); err != nil {
		return err
	}
	return v.finishDraftPurges(tx)
}

func (v *vault) finishDraftPurges(tx *sql.Tx) error {
	rows, err := tx.Query(`SELECT substr(k.key,7),value FROM desk_kv k WHERE k.key GLOB 'purge:*'
 AND NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.uid=substr(k.key,7))
 AND NOT EXISTS(SELECT 1 FROM desk_conflict c WHERE json_extract(c.body,'$.uid')=substr(k.key,7))`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var pending [][2]string
	for rows.Next() {
		var p [2]string
		if err = rows.Scan(&p[0], &p[1]); err != nil {
			return err
		}
		pending = append(pending, p)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	for _, d := range pending {
		uid, tomb := d[0], d[1]
		if _, err = tx.Exec("UPDATE desktop_journal SET data=?,full=1 WHERE kind='record_draft' AND uid=? AND owner=?", tomb, uid, v.user.ID); err != nil {
			return err
		}
		if _, err = tx.Exec("UPDATE desk_archive SET data=? WHERE kind='record_draft' AND uid=?", tomb, uid); err != nil {
			return err
		}
		if err = v.redactDraftEvents(tx, uid, tomb); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM desk_kv WHERE key=?", "purge:"+uid); err != nil {
			return err
		}
	}
	return nil
}

// Event bodies are serialized as text, including inside journal rows.
// Only replace existing snapshots. Keep choices, causes, dates and IDs.
const draftEventReplacement = `
 ,'$.change.data',json(?1),'$.conflict.base',json(?1),
 '$.conflict.next',json(?1),'$.conflict.remote',json(?1),'$.result',json(?1)`

const draftEventMatch = `(
 (json_extract(body,'$.type')='recovered'
 AND json_extract(body,'$.change.kind')='record_draft' AND json_extract(body,'$.change.uid')=?3)
 OR (json_extract(body,'$.type') IN ('conflict','resolution')
 AND json_extract(body,'$.conflict.kind')='record_draft' AND json_extract(body,'$.conflict.uid')=?3)
)`

// Preserve cursor tokens and outbox receipts. The server redacts delayed
// events before insertion, so their immutable requests remain replayable.
func (v *vault) redactDraftEvents(tx *sql.Tx, uid, tomb string) error {
	row, err := store.DecodeRow([]byte(tomb))
	if err != nil || uid == "" || row["deleted"] != 1. || row["user_id"] != float64(v.user.ID) {
		return store.ErrInvalid
	}
	if _, err = tx.Exec("UPDATE desktop_context SET quiet=1 WHERE id=1"); err != nil {
		return err
	}
	if _, err = tx.Exec(`UPDATE desktop_event SET body=json_replace(body`+draftEventReplacement+`)
 WHERE user_id=?2 AND `+draftEventMatch, tomb, v.user.ID, uid); err != nil {
		return err
	}
	match := strings.ReplaceAll(draftEventMatch, "body", "json_extract(data,'$.body')")
	for _, table := range []string{"desktop_head", "desktop_journal", "desk_remote", "desk_archive"} {
		owner := "owner"
		if table == "desk_remote" || table == "desk_archive" {
			owner = "json_extract(data,'$.user_id')"
		}
		if _, err = tx.Exec(`UPDATE `+table+` SET data=json_set(data,'$.body',
 json_replace(json_extract(data,'$.body')`+draftEventReplacement+`)||'')
 WHERE kind='desktop_event' AND `+owner+`=?2 AND `+match, tomb, v.user.ID, uid); err != nil {
			return err
		}
	}
	_, err = tx.Exec("UPDATE desktop_context SET quiet=0 WHERE id=1")
	return err
}
