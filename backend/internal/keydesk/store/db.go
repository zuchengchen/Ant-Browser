// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Store wraps the encrypted database. All writes go through the write mutex so that
// SQLite never has to arbitrate between concurrent writers.
type Store struct {
	db            *sql.DB
	path          string
	key           []byte
	wmu           sync.Mutex
	fields        *fieldCache
	search        *searchCache
	recordColumns string
}

// Options control Open.
type Options struct {
	// BackupDir receives the automatic pre-migration backup.
	BackupDir string
	// Migrations overrides the built-in migration list (tests only).
	Migrations []string
}

// Open opens (creating if needed) the encrypted database at path and applies migrations.
func Open(path string, key []byte, opt Options) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := rawOpen(path, key)
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, path: path, key: key, fields: &fieldCache{}, search: &searchCache{}}
	// Earlier migration snapshots use the same record scanner during upgrade rehearsals.
	s.recordColumns = rawCols + ",'unverified','',0,0,NULL"
	migs := opt.Migrations
	if migs == nil {
		migs = migrations
	}
	if err := s.migrate(migs, opt.BackupDir); err != nil {
		db.Close()
		return nil, err
	}
	switch {
	case slices.Contains(migs, recordSchedulableMigration):
		s.recordColumns = rawColsWithPrefix + ",r.logged_in,r.refunded,r.schedulable"
	case slices.Contains(migs, recordRefundedMigration):
		s.recordColumns = rawColsWithPrefix + ",r.logged_in,r.refunded,NULL"
	case slices.Contains(migs, recordLoggedInMigration):
		s.recordColumns = rawColsWithPrefix + ",r.logged_in,0,NULL"
	case slices.Contains(migs, recordPrefixMigration):
		s.recordColumns = rawColsBeforeLoggedIn
	case slices.Contains(migs, loginVerificationMigration):
		s.recordColumns = rawCols + ",r.login_status,'',0,0,NULL"
	}
	if err := s.initBusiness(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	if err := s.fields.load(context.Background(), db); err != nil {
		db.Close()
		return nil, err
	}
	if err := s.search.load(context.Background(), db); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

// DB exposes the handle for tests and maintenance commands.
func (s *Store) DB() *sql.DB { return s.db }

// Path returns the database file path.
func (s *Store) Path() string { return s.path }

func (s *Store) migrate(migs []string, backupDir string) error {
	var ver int
	if err := s.db.QueryRow("PRAGMA user_version").Scan(&ver); err != nil {
		return err
	}
	if ver >= len(migs) {
		return nil
	}
	if ver > 0 {
		if backupDir == "" {
			return errors.New("数据库需要升级，但没有配置备份目录")
		}
		name := fmt.Sprintf("keymemo-premigrate-v%d-%s.db", ver, time.Now().UTC().Format("20060102-150405"))
		if _, err := s.BackupTo(context.Background(), filepath.Join(backupDir, name)); err != nil {
			return fmt.Errorf("升级前备份失败：%w", err)
		}
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	for i := ver; i < len(migs); i++ {
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		switch migs[i] {
		case subscriptionTiersMigration:
			err = s.migrateSubscriptionTiers(context.Background(), tx)
		case intelligenceStatusMigration:
			err = s.migrateIntelligenceStatus(context.Background(), tx)
		case antWeeklyHistoryMigration:
			err = s.migrateAntWeeklyHistory(context.Background(), tx)
		case splitProfitMigration:
			err = migrateSplitProfit(context.Background(), tx)
		case sub2APIFieldsMigration:
			err = migrateSub2APIFields(context.Background(), tx)
		case recordPrefixMigration:
			err = s.migrateRecordPrefixes(context.Background(), tx)
		case billingFieldsMigration:
			err = migrateBillingFields(context.Background(), tx)
		case billingChargedTextMigration:
			err = migrateBillingChargedText(context.Background(), tx)
		case deletedGroupSearchMigration:
			err = s.migrateDeletedGroupSearch(context.Background(), tx)
		default:
			_, err = tx.Exec(migs[i])
		}
		if err != nil {
			tx.Rollback()
			return fmt.Errorf("迁移 %d 失败：%w", i+1, err)
		}
		if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", i+1)); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func now() string { return time.Now().UTC().Format(time.RFC3339) }
