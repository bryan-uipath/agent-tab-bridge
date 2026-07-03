# Overrides

Drop local files here to override production assets. Point a `config.json`
`overrides` entry at one, and the extension redirects the matching production
request to the bridge, which serves the file from this directory:

```json
"overrides": [
  { "match": "remoteEntry.js", "file": "flow-remoteEntry.js" }
]
```

- `match` is a declarativeNetRequest `urlFilter` (substring / `*` wildcards) tested
  against the request URL. The matched host must be in `manifest.json`
  `host_permissions`.
- `file` is resolved inside this directory and served at
  `http://127.0.0.1:<port>/override/<file>` with `Cache-Control: no-store`, so
  edits show up on the next reload.

Overrides only apply to **enabled** tabs and require **relaxing CSP** on those
tabs (the extension strips `content-security-policy`), so keep them off unless
you're actively prototyping. Files in this directory (other than this README)
are gitignored.
