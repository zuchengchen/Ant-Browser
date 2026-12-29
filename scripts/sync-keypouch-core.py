"""Copy the offline subset of the adjacent KeyPouch Go sources. No server, network listener or C dependency."""
from pathlib import Path
import re
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
src = (Path(sys.argv[1]) if len(sys.argv)>1 else root.parent/'KeyPouch')/'internal'
dst = root/'backend/internal/keydesk'

def span(code,a,b):
    i = code.index(a)
    return code[i:code.index(b,i)]

def save(name,code):
    text = code.replace('"keymemo/internal/', '"ant-chrome/backend/internal/keydesk/')
    text = text.replace('for existing := range strings.FieldsFuncSeq(', 'for _, existing := range strings.FieldsFunc(')
    (dst/name).write_text('// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.\n'+text)
    subprocess.run(['gofmt','-w',dst/name],check=True)

def load(name):
    return (src/'store'/(name+'.go')).read_text()

def replace_exact(code, old, new, count=1):
    if code.count(old) != count:
        raise ValueError(f'KeyPouch search source changed around {old!r}')
    return code.replace(old, new)

for name in ('billing business schema search record_import record_duplicates record_prefix_migration records drafts groups outlook_mailboxes '
             'profit_migration subscription_migration raw_info_migration intelligence_migration api_test_result ant_schema ant_migration '
             'desktop_journal_schema desktop_journal desktop_protocol').split():
    if not (src/'store'/(name+'.go')).exists():
        if name in ('raw_info_migration','desktop_protocol'): continue
        raise Exception(name)
    code = load(name)
    # Ant's All Accounts query can include the trash on explicit keyword searches.
    if name == 'records':
        code = replace_exact(code, '\tDeleted   bool\n',
                             '\tDeleted   bool\n\tIncludeDeleted bool // Include the trash in a keyword search across all groups.\n')
        code = replace_exact(code, '// ListRecords returns one page', '''func (lq ListQuery) includesDeletedMatches() bool {
    return lq.IncludeDeleted && !lq.Deleted && lq.GroupID == 0 && strings.TrimSpace(lq.Q) != ""
}

// ListRecords returns one page''')
        code = replace_exact(code, '\tcase lq.Sort == "group":', '''\tcase lq.Sort == "group" && lq.includesDeletedMatches():
        sortExpr = `(CASE WHEN r.deleted_at IS NOT NULL THEN '已删除' ELSE (SELECT name FROM grp WHERE id = r.group_id) END) COLLATE NOCASE`
    case lq.Sort == "group":''')
        code = replace_exact(code, '\tif !sqlSort {', '\tincludeDeleted := lq.includesDeletedMatches()\n\tif !sqlSort {')
        code = replace_exact(code, 'lq.CreatorID, lq.Deleted,', 'lq.CreatorID, lq.Deleted, includeDeleted,', count=2)
    if name == 'search':
        code = replace_exact(code, 'creatorID int64, deleted bool,', 'creatorID int64, deleted, includeDeleted bool,')
        code = replace_exact(code, '|| e.deleted != deleted ||', '|| (!includeDeleted && e.deleted != deleted) ||')
    # Offline records keep a JS-safe key across the initial upload. The server
    # verifies the independent UID before touching an existing numeric key.
    for table in ('record','outlook_mailbox','grp','field_def','history'):
        seq = 'desk_id()' if table!='history' else '-desk_id()'
        code = re.sub(r'INSERT INTO '+table+r' \(([^)]+)\)(\s+VALUES \()', r'INSERT INTO '+table+r' (id, \1)\2'+seq+', ',code)
    # The desktop outbox and the business write share one durable transaction.
    for method in {'records': ('CreateRecord', 'UpdateRecord'), 'drafts': ('PutDraft', 'DeleteDraft'),
                   'groups': ('DeleteGroup',)}.get(name, ()):
        start = code.index('func (s *Store) '+method+'(')
        end = code.index('\n}', start)
        body = code[start:end]
        if body.count('s.db.BeginTx(ctx, nil)') != 1 or 'tx.Commit()' not in body:
            raise ValueError(f'{method} transaction changed upstream')
        body = body.replace('s.db.BeginTx(ctx, nil)', 's.beginDesktopWrite(ctx)')
        body = body.replace('tx.Commit()', 'commitDesktopWrite(ctx, tx)')
        code = code[:start] + body + code[end:]
    save('store/'+name+'.go',code)
save('auth/auth.go',(src/'auth/auth.go').read_text())
u=load('users')
save('store/users.go','package store\nimport("context";"errors";"strings";"time")\n'+span(u,'// Sentinel errors','// CreateUser')+span(u,'func (s *Store) ListUsers','// SetUserDisabled'))
extra = '''package store
import("context";"database/sql")
'''
for name in ('ant_instances','ant_open_credentials','gpt_plugin','login_sources','login_verification'):
    extra += '\n'.join(re.findall(r'const \w+Migration = `[^`]*`',load(name)))+'\n'
extra+=span(load('login_verification'),'func loginStatusHistory','func beginLoginAttempt')
extra+=span(load('sub2api_info'),'const sub2APIFieldsMigration','type RecordInfoResult')
extra+=span(load('sub2api_info'),'func schedulingChange','func (s *Store) SetRecordSchedulable')
save('store/extra.go',extra)
d=load('db')
# Only the server seeds business_config. Creating it on a partially downloaded
# desktop replica would give the row a different UID before its first pull.
d=d.replace(span(d, '\tif err := s.initBusiness(', '\tif err := s.fields.load('), '')
save('store/db.go','package store\nimport ("context";"database/sql";"errors";"fmt";"os";"path/filepath";"slices";"sync";"time")\n'+span(d,'// Store wraps','// ParseKey')+span(d,'// Options control','// BackupTo')+d[d.index('func now()'):])
s=(src/'server/server.go').read_text().replace("s.infoBatches.removeGroup(id)", "")
s = replace_exact(s, '\ttotal, items, err := s.Store.ListRecords(r.Context(), query)',
                  '\tquery.IncludeDeleted = r.URL.Query().Get("include_deleted") == "1"\n'
                  '\ttotal, items, err := s.Store.ListRecords(r.Context(), query)')
routes='\n'.join(l for l in span(s,'func (s *Server) Handler()', 'func securityHeaders').splitlines()
                 if 'mux.HandleFunc' in l and any(k in l for k in ('/api/groups','/api/fields','/api/records','/api/drafts','/api/business','GET /api/users'))
                 and not any(k in l for k in ('/schedulable','/api-test','/refresh-info','/refresh-scheduling')))
save('api/routes.go','''package api
import ("context";"encoding/json";"errors";"fmt";"net/http";"strconv";"strings";"keymemo/internal/store")
func(s *Server) routes(mux *http.ServeMux) {
'''+routes+'\n s.outlookMailboxRoutes(mux)\n}\n'+span(s,'func writeJSON','// clientIP')+span(s,'func (s *Server) listUsers','func (s *Server) createUser')+span(s,'func (s *Server) listGroups','// ---- export'))
for name in ('drafts','outlook_mailboxes'):
    save('api/'+name+'.go',(src/'server'/(name+'.go')).read_text().replace('package server','package api'))
