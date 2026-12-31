#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$HOME/SSJ_Backend"
exec 9>"$HOME/sj-migration/deploy.lock"
flock -n 9 || { echo "Another deployment is running"; exit 1; }
[[ $(git branch --show-current) == main ]] && git diff --quiet HEAD || { echo "Check branch or tracked changes"; exit 1; }
git pull --ff-only origin main
npm ci
(
  export PGHOST=shyamjagat-production.cp2iw8w40xi7.us-east-2.rds.amazonaws.com
  export PGPORT=5432 PGDATABASE=shyamjagat PGUSER=sjadmin PGSSLMODE=verify-full
  export PGSSLROOTCERT="$HOME/sj-migration/ca.pem"
  unset PGPASSWORD
  pending=$(DOTENV_CONFIG_QUIET=true node --input-type=module <<'JS'
import {sql} from './src/config/database.js';
import fs from 'node:fs';
import {env} from './src/config/env.js';
const url=new URL(env.databaseUrl);
if (url.hostname!==process.env.PGHOST || url.pathname!=='/shyamjagat') throw Error('Unexpected database');
const applied=new Set((await sql`select name from schema_migrations`).map(r=>r.name));
const files=fs.readdirSync('src/db/migrations').filter(f=>f.endsWith('.sql')).sort();
if ([...applied].some(f=>!files.includes(f))) throw Error('Migration history missing from checkout');
for (const file of files) if (!applied.has(file)) console.log(file);
process.exit(0);
JS
)
  [[ -n $pending ]] || { echo "Schema already current"; exit 0; }
  printf 'Pending migrations\n%s\n' "$pending"
  read -rs -p "Paste current sjadmin password and press Enter: " PGPASSWORD </dev/tty
  echo
  export PGPASSWORD
  backup="$HOME/sj-migration/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ).dump"
  pg_dump -w -Fc -f "$backup"
  pg_restore -f /dev/null "$backup"
  echo "Backup verified $backup"
  while IFS= read -r file; do
    [[ $file =~ ^[0-9]+[a-z]?_[a-zA-Z0-9_-]+\.sql$ ]] || { echo "Unexpected filename"; exit 1; }
    psql -X -w -v ON_ERROR_STOP=1 -v name="$file" -v path="src/db/migrations/$file" <<'SQL'
BEGIN;
SET LOCAL lock_timeout='10s';
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
SELECT NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name=:'name') AS pending \gset
\if :pending
\echo Applying :name
\i :path
INSERT INTO schema_migrations(name) VALUES (:'name');
\endif
COMMIT;
SQL
  done <<< "$pending"
)
pm2 restart ssj-api
curl -fsS --retry 8 --retry-delay 1 --retry-connrefused http://127.0.0.1:5000/api/v1/health
echo
curl -fsS https://admin.shyamjagat.com/api/v1/health
echo
