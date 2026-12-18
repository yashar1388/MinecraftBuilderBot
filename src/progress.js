'use strict'
const fs = require('fs')

// Progress lives next to the build file: house.json -> house.json.progress.json
// It is tied to a hash of the plan (blocks + origin + mode), so if you change
// any of those, the old progress is ignored instead of skipping the wrong steps.
class Progress {
  constructor (buildFile, hash, total, kind = '') {
    // One progress file per plan (file + origin + layers + mode...), so building
    // different slices or origins of the same file never mix up their progress.
    this.legacyFile = buildFile + (kind ? '.' + kind : '') + '.progress.json'
    this.file = buildFile + (kind ? '.' + kind : '') + '.' + hash.slice(0, 8) + '.progress.json'
    this.hash = hash
    this.total = total
    this.next = 0
  }

  load () {
    for (const f of [this.file, this.legacyFile]) {
      try {
        const p = JSON.parse(fs.readFileSync(f, 'utf8'))
        if (p.hash === this.hash && Number.isInteger(p.next)) { this.next = Math.min(p.next, this.total); break }
      } catch { /* no progress yet */ }
    }
    return this.next
  }

  save () {
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ hash: this.hash, next: this.next, total: this.total, savedAt: new Date().toISOString() }, null, 2))
    fs.renameSync(tmp, this.file)
  }

  clear () {
    try { fs.unlinkSync(this.file) } catch { /* fine */ }
    try {
      const p = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'))
      if (p.hash === this.hash) fs.unlinkSync(this.legacyFile)
    } catch { /* fine */ }
  }
}

module.exports = { Progress }
