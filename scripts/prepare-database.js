// Server must be stopped. Preserve DB+WAL and restore on any migration/seed error.
const fs = require('fs')
const path = require('path')
const environment = process.env.ENVIRONMENT || 'development'
const config = require('../config/knexfile')[environment]
if (!config || config.client !== 'sqlite3' || typeof config.connection.filename !== 'string')
  throw new Error('Automatic setup supports SQLite only; migrate other backends explicitly.')
const filename = path.resolve(config.connection.filename)
const existing = fs.existsSync(filename)
const stamp = `${Date.now()}-${process.pid}`
const backup = `${filename}.backup-${stamp}`
const suffixes = ['', '-wal', '-shm']
const preserved = suffixes.filter(s => fs.existsSync(filename + s))
if (existing) {
  for (const suffix of preserved) fs.copyFileSync(filename + suffix, backup + suffix, fs.constants.COPYFILE_EXCL)
  console.log(`Database snapshot: ${backup}. Existing users/workspaces will not be reseeded.`)
} else fs.mkdirSync(path.dirname(filename), {recursive: true})
let knex
async function main() {
  let error
  try {
    knex = require('knex')(config)
    await knex.migrate.latest()
    if (!existing) await knex.seed.run()
  } catch (e) { error = e }
  finally {
    if (knex) { try { await knex.destroy() } catch (e) { error = error || e } }
  }
  if (error) {
    console.error(`Database preparation failed: ${error.message}`)
    try {
      for (const suffix of suffixes) {
        if (fs.existsSync(filename + suffix)) fs.renameSync(filename + suffix, filename + suffix + `.failed-${stamp}`)
      }
      if (existing) for (const suffix of preserved) fs.copyFileSync(backup + suffix, filename + suffix)
      console.error(existing ? `Original database restored. Backup: ${backup}` : 'Failed initial database preserved as .failed-*; rerun setup after fixing the reported error.')
    } catch (restore) { console.error(`Database restore failed: ${restore.message}. Keep backups at ${backup} and stop before restarting.`) }
    process.exitCode = 1
  } else console.log(existing ? 'Database migrated without reseeding.' : 'New example database initialized.')
}
main().catch(e => { console.error(e); process.exitCode = 1 })
