# Mobile/Apps/

| folder | what | who changes it |
|---|---|---|
| `OOTB/<APP>/` | IBM's app sources as shipped (download from the MAS Configuration app on a release where the app is stock) | only `mdt mobile ootb app <download>` |
| `CUSTOMIZED/<APP>/` | your app: what gets built, pushed and published | you |

The folder name (`TECHMOBILE`) must be the same on both sides; the app id comes
from `src/app.xml`. `mdt mobile ootb app` creates CUSTOMIZED as a copy the first time.
`mdt mobile diff <app>` writes `patches/<app>.patch`.

On a Maximo update: `mdt mobile ootb app <new download>` replaces OOTB, then
`mdt mobile upgrade` merges IBM's changes into CUSTOMIZED (base = OOTB at the last commit).
