🔴 **Fix 3 problems before you merge.**

1. **Anyone who can push a branch here can use the App's signing key.**  
   A pull request can change the workflow that receives the key. The key also signs in to the App's other installations. See [`pulld-review.yml:39`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L39).  
   **Fix:** Keep the key in a trusted publisher. Give pull requests a short-lived key for this repository only.

2. **A pull request can be marked ready with no CI.**  
   The renamed review job counts as passing CI when no check is required. See [`onboard.ts:161`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/onboard.ts#L161).  
   **Fix:** Keep the old job name, or leave the review job out of the CI result.

3. **Reviews can stop on open pull requests after you switch Apps.**  
   The new App edits the old App's comment. If GitHub refuses, no review is posted. See [`pulld-review.yml:37`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L37).  
   **Fix:** Move the review state to a new comment and retire the old one.

**This change:** Reviews now come from one GitHub App with the Pulld name and logo.  
Covers all 27 changed files at [`96dd35d`](https://github.com/harlan-zw/pulld/commit/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9). Your tests were not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" alt="" align="absmiddle"> Pulldemon</a> with Codex · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
