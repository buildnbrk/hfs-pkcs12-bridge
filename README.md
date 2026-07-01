# pkcs12-bridge

An [HFS v3](https://github.com/rejetto/hfs) plugin that watches HFS's ACME certificate (`acme.cer` / `acme.key`) and automatically converts it into a PKCS#12 (`.pfx`) bundle whenever it changes — including on automatic ACME renewal.

Useful for feeding HFS's certificate into any other local service that requires PKCS#12 for TLS (Jellyfin, Plex, etc.), without running a separate `stunnel` process or manually re-exporting the bundle every renewal.

## How it works

1. Watches the directories containing `acme.cer` and `acme.key` for changes (directory-level watching survives the file being replaced on renewal, not just edited in place).
2. Debounces changes (default 2s) so it doesn't react to a half-written file mid-renewal.
3. Runs `openssl pkcs12 -export` to build a `.pfx` in a temp file, then atomically renames it into place.
4. Optionally runs a shell command afterward (e.g. to restart/reload the consuming service).
5. Also regenerates on HFS's own `httpsReady` event, as a belt-and-suspenders trigger right after a certificate reload.

## Requirements

- HFS v3, plugin API ≥ 4
- `openssl` available on the system `PATH` (preinstalled on most Linux/macOS systems; on Windows, install OpenSSL and ensure it's on `PATH`)

## Installation

1. Copy `plugin.js` into a new folder under HFS's `plugins` directory (e.g. `plugins/pkcs12-bridge/plugin.js`), or install it through HFS's plugin manager if you publish it there.
2. Restart HFS or reload plugins.
3. Open **Admin panel → Plugins → pkcs12-bridge** and fill in the configuration below.

## Configuration

| Setting | Description | Default |
|---|---|---|
| ACME certificate (`cert_path`) | Path to HFS's PEM certificate file | `~/.hfs/acme.cer` |
| ACME private key (`key_path`) | Path to HFS's PEM private key file | `~/.hfs/acme.key` |
| Output PKCS#12 file (`output_path`) | Where to write the generated `.pfx` | `~/.hfs/acme.pfx` |
| PKCS#12 password (`pfx_password`) | **Required.** Password protecting the `.pfx`; must match whatever the consuming application expects | — |
| Friendly name (`friendly_name`) | Label embedded in the PKCS#12 bundle | `acme` |
| Reload command (`reload_command`) | Optional shell command run after each regeneration, e.g. to restart the consuming service | — |
| Debounce (`debounce_ms`) | Milliseconds to wait after a file change before regenerating | `2000` |

## Security considerations

This plugin handles private key material, so a few things are worth knowing before deploying it:

- **The generated `.pfx` is chmod'd to `600`** right after creation (best-effort; ignored on filesystems without unix permissions) since it embeds your private key. Confirm the resulting permissions match your expectations on your platform.
- **The PKCS#12 password is passed to `openssl` via an environment variable**, not a command-line argument, so it isn't visible to other local users via `ps` or `/proc/<pid>/cmdline` while the conversion runs.
- **`reload_command` runs an arbitrary shell command** configured by whoever has access to HFS's admin panel/plugin config. Only set this if you trust everyone with access to that config, and don't expose the HFS admin panel to untrusted users.
- **HFS stores the configured password in its own config file**, in plaintext, as plugin settings normally are. Make sure that config file (and the HFS admin panel) are only accessible to people you trust with your private key.
- The plugin only touches local files and runs `openssl`/your optional reload command locally — it makes no network calls of its own.
- Cert/key/output paths are admin-configured (not derived from untrusted/remote input), and the `openssl` invocation uses `execFile` with an argument array rather than a shell, so there's no shell-injection surface there. The optional reload command is the one place a shell is invoked, intentionally, on a string you provide yourself.
- The plugin removes any pre-existing `.tmp` file at the output path right before regenerating, so a symlink planted there by another local user can't cause the certificate/key material to be written through it. This mainly matters on shared/multi-user systems; a typical single-user `~/.hfs` setup isn't exposed to it.

If you spot anything else, please open an issue or PR.

## License

MIT — see [LICENSE](LICENSE).
