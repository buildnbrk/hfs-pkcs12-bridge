'use strict'
// pkcs12-bridge — HFS v3 plugin
// Watches HFS's ACME certificate (acme.cer / acme.key) and converts it to a
// PKCS#12 (.pfx) file in real time, so it can be fed to any other service
// that requires PKCS#12 for TLS (Jellyfin, Plex, etc.) instead of using
// stunnel.

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')

exports.description = "Converts HFS's ACME certificate (acme.cer/acme.key) to a PKCS#12 (.pfx) file automatically whenever it changes, for use with any other application's HTTPS/TLS settings that requires a PKCS#12 bundle."
exports.version = 1
exports.apiRequired = 4 // real_path config, subscribeConfig, async init/unload

const DEFAULT_DIR = path.join(os.homedir(), '.hfs')

exports.config = {
  cert_path: {
    type: 'real_path',
    label: 'ACME certificate (.cer)',
    defaultValue: path.join(DEFAULT_DIR, 'acme.cer'),
    files: true,
    folders: false,
    helperText: "Path to HFS's PEM certificate file (the one HFS itself uses for HTTPS)."
  },
  key_path: {
    type: 'real_path',
    label: 'ACME private key (.key)',
    defaultValue: path.join(DEFAULT_DIR, 'acme.key'),
    files: true,
    folders: false,
    helperText: "Path to HFS's PEM private key file."
  },
  output_path: {
    type: 'real_path',
    label: 'Output PKCS#12 file (.pfx)',
    defaultValue: path.join(DEFAULT_DIR, 'acme.pfx'),
    files: true,
    folders: false,
    helperText: "Where to write the generated .pfx (defaults to acme.pfx, next to acme.cer/acme.key). Point the other application's certificate path at this file."
  },
  pfx_password: {
    type: 'string',
    label: 'PKCS#12 password',
    required: true,
    inputProps: { type: 'password' },
    helperText: "Must match the password you enter in the other application's TLS/certificate settings."
  },
  friendly_name: {
    type: 'string',
    label: 'Friendly name (optional)',
    defaultValue: 'acme'
  },
  reload_command: {
    type: 'string',
    label: 'Command to run after regenerating (optional)',
    helperText: 'E.g. "sudo systemctl restart jellyfin" or "sudo systemctl restart <your-service>". Must be runnable by the HFS process without an interactive password prompt (see README). Leave blank to just regenerate the file and restart/reload the other application yourself.'
  },
  debounce_ms: {
    type: 'number',
    label: 'Debounce (ms)',
    defaultValue: 2000,
    helperText: 'How long to wait after a file change before regenerating, to avoid reacting to a half-written file.'
  }
}

exports.init = api => {
  const log = (...a) => api.log('pkcs12-bridge:', ...a)
  let watchers = []
  let timer = null
  let converting = false

  function convert() {
    if (converting) return scheduleConvert() // a change arrived mid-conversion, try again after
    const certPath = api.getConfig('cert_path')
    const keyPath = api.getConfig('key_path')
    const outPath = api.getConfig('output_path')
    const password = api.getConfig('pfx_password') || ''
    const name = api.getConfig('friendly_name') || 'acme'
    const reloadCmd = (api.getConfig('reload_command') || '').trim()

    if (!certPath || !keyPath || !outPath)
      return log('cert_path/key_path/output_path not configured yet, skipping')
    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath))
      return log('cert or key file not found yet, skipping (', certPath, keyPath, ')')

    converting = true
    const tmpPath = outPath + '.tmp'
    // remove any pre-existing tmpPath first: if it were a symlink left by
    // another local user, openssl/chmod would follow it instead of writing
    // a fresh regular file (defense-in-depth on shared/multi-user systems)
    try { fs.unlinkSync(tmpPath) } catch {}
    // password is passed via env var (not argv) so it doesn't show up in
    // `ps`/process listings visible to other local users
    const args = [
      'pkcs12', '-export',
      '-out', tmpPath,
      '-inkey', keyPath,
      '-in', certPath,
      '-passout', 'env:PKCS12_BRIDGE_PWD',
      '-name', name,
    ]
    execFile('openssl', args, { env: { ...process.env, PKCS12_BRIDGE_PWD: password } }, (err, stdout, stderr) => {
      if (err) {
        converting = false
        return log('openssl failed:', (stderr || err.message || '').toString().trim())
      }
      // the .pfx contains the private key, so lock it down to the owner
      // before it's visible at its final path (best-effort; ignore on
      // platforms/filesystems that don't support unix permissions)
      fs.chmod(tmpPath, 0o600, () => {
        fs.rename(tmpPath, outPath, err2 => {
          converting = false
          if (err2) return log('could not move generated file into place:', err2.message)
          log('regenerated', outPath)
          if (reloadCmd)
            execFile('/bin/sh', ['-c', reloadCmd], (err3, so, se) => {
              if (err3) log('reload command failed:', (se || err3.message || '').toString().trim())
              else log('reload command executed:', reloadCmd)
            })
        })
      })
    })
  }

  function scheduleConvert() {
    clearTimeout(timer)
    const ms = Number(api.getConfig('debounce_ms')) || 2000
    timer = setTimeout(convert, ms)
  }

  function setupWatchers() {
    for (const w of watchers) try { w.close() } catch {}
    watchers = []
    const certPath = api.getConfig('cert_path')
    const keyPath = api.getConfig('key_path')
    const watchTargets = [certPath, keyPath].filter(Boolean)
    const dirs = new Set(watchTargets.map(p => path.dirname(p)))
    const names = new Set(watchTargets.map(p => path.basename(p)))
    for (const dir of dirs) {
      try {
        // watch the directory (not the file) so we survive the file being
        // replaced/renamed by HFS's ACME renewal, not just edited in place
        const w = fs.watch(dir, (event, filename) => {
          if (filename && names.has(filename)) scheduleConvert()
        })
        watchers.push(w)
      } catch (e) {
        log('could not watch', dir, '-', e.message)
      }
    }
  }

  setupWatchers()
  scheduleConvert() // make sure a .pfx exists at startup, even before any change

  const offWatchedPaths = api.subscribeConfig(['cert_path', 'key_path'], () => {
    setupWatchers()
    scheduleConvert()
  })
  const offOtherConfig = api.subscribeConfig(['output_path', 'pfx_password', 'friendly_name'], () => {
    scheduleConvert()
  })
  // belt-and-suspenders: also react when HFS's own https server (re)loads
  // its certificate, which happens right after an ACME renewal
  const offHttps = api.events.on('httpsReady', () => scheduleConvert())

  return {
    unload() {
      for (const w of watchers) try { w.close() } catch {}
      clearTimeout(timer)
      try { offWatchedPaths && offWatchedPaths() } catch {}
      try { offOtherConfig && offOtherConfig() } catch {}
      try { offHttps && offHttps() } catch {}
    }
  }
}
