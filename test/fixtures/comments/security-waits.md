🔴 **Fix 1 problem before you merge.**

**Anyone who can push a branch here can use the App's signing key.**  
A pull request can change the workflow that receives the key. The key also signs in to the App's other installations. See [`pulld-review.yml:39`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L39).  
**Fix:** Keep the key in a trusted publisher. Give pull requests a short-lived key for this repository only.

The separate security check did not run. It runs when these problems are fixed.

**This change:** Reviews now come from one GitHub App with the Pulld name and logo.  
Reviewed [`96dd35d`](https://github.com/harlan-zw/pulld/commit/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9): all 27 changed files. Tests not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Codex · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
