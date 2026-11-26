# Flagsweep for VS Code

Above every Flagsmith flag read, the flag's live value in each environment.
Reads that break with that value are underlined:

- **red:** the code and Flagsmith disagree, or the flag doesn't exist.
- **yellow:** an experiment read that records no exposure.
- **blue:** a finished flag that can be removed.

Hover a read for the details. The status bar shows the count; click it to refresh.
Results update on save.

## Install

```sh
cd vscode && npm run package          # builds flagsweep.vsix
code --install-extension flagsweep.vsix
```

Or in VS Code: Extensions → ⋯ → Install from VSIX.

## Setup

1. Settings: `flagsweep.apiUrl` (for example `http://localhost:8000/api/v1`) and
   `flagsweep.projectId`.
2. Command palette: **Flagsweep: Set API key**. The key is kept in VS Code's
   secret storage.
3. Until Flagsweep is on npm, set `flagsweep.command` to
   `node /path/to/flagsweep/dist/cli.js`.

To try it from this repository, open the `vscode` folder and press F5.

`node vscode/test/run.js` runs it inside VS Code against a live Flagsmith (set
`FLAGSMITH_API_URL`, `FLAGSMITH_API_KEY` and `FLAGSMITH_PROJECT_ID` first), and
prints what the editor shows.
