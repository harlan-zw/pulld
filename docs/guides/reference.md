# Commands and package API

Run `npx pulldemon --help` for every command and flag.
If you install the package globally, `pulld` is the short name of the same command.

| Task | Commands |
| --- | --- |
| Review | `review`, `doctor`, `auth` |
| Connect GitHub | `login`, `init`, `onboard`, `app create`, `relay deploy` |
| Run the service | `service`, `start`, `status`, `pause`, `resume`, `ui` |
| Follow jobs | `ps`, `submit`, `watch`, `cancel` |
| Monitors and reports | `monitors run`, `collect`, `digest`, `eval`, `tool` |

## Package API

Entry points: `pulldemon`, `pulldemon/presets`, `pulldemon/protocol`, `pulldemon/profile`, `pulldemon/daemon`, `pulldemon/drivers`, `pulldemon/publisher`, `pulldemon/github`, `pulldemon/tools`, `pulldemon/automation`, and `pulldemon/automations`.
