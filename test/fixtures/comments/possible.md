🟡 **Please check 1 possible problem.**

**The check may pass when a job is cancelled.**  
A cancelled job is neither a success nor a failure, and the check looks only for failures. See [`check.yml:31`](https://github.com/harlan-zw/pulld/blob/cd83b57818cb599f8a92ddc7f9ca7f3e5f72c682/.github/workflows/check.yml#L31). The reviewer could not confirm this.

**This change:** The required check now fails when the `changes` job fails. Before, GitHub counted the skipped job as a pass.  
Covers both changed files at [`cd83b57`](https://github.com/harlan-zw/pulld/commit/cd83b57818cb599f8a92ddc7f9ca7f3e5f72c682). Your tests were not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" alt="" align="absmiddle"> Pulldemon</a> with Claude Opus 5.5 · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
