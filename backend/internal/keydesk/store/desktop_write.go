package store

import (
	"context"
	"database/sql"
)

type desktopWriteKey struct{}

type desktopWrite struct {
	prepare func(context.Context, *sql.Tx) error
	finish  func(context.Context, *sql.Tx) error
}

// WithDesktopWrite attaches hooks to a record or draft write transaction.
// A failure in either hook rolls back the entire write.
func WithDesktopWrite(ctx context.Context, prepare, finish func(context.Context, *sql.Tx) error) context.Context {
	return context.WithValue(ctx, desktopWriteKey{}, desktopWrite{prepare: prepare, finish: finish})
}

func (s *Store) beginDesktopWrite(ctx context.Context) (*sql.Tx, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	hooks, _ := ctx.Value(desktopWriteKey{}).(desktopWrite)
	if hooks.prepare != nil {
		if err := hooks.prepare(ctx, tx); err != nil {
			_ = tx.Rollback()
			return nil, err
		}
	}
	return tx, nil
}

func commitDesktopWrite(ctx context.Context, tx *sql.Tx) error {
	hooks, _ := ctx.Value(desktopWriteKey{}).(desktopWrite)
	if hooks.finish != nil {
		if err := hooks.finish(ctx, tx); err != nil {
			return err
		}
	}
	return tx.Commit()
}
