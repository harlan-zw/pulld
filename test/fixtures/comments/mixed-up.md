🔴 **Fix 2 problems before you merge.**

1. **exportRows returns before the rows are written.**  
   forEach ignores the promises. A caller that closes the file next loses rows. See [`export.ts:2`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/export.ts#L2).  
   **Fix:** Keep the for...of loop with await, or return Promise.all(rows.map(write)).

2. **exportRows returns before the rows are written.**  
   forEach ignores the promises. A caller that closes the file next loses rows. See [`export.ts:212`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/export.ts#L212).  
   **Fix:** Keep the for...of loop with await, or return Promise.all(rows.map(write)).

We cannot tell if this is repaired. It can be one problem that moved, or two. Both stay open until both are gone.

**This change:** Reviews now come from one GitHub App with the Pulld name and logo.  
Reviewed [`96dd35d`](https://github.com/harlan-zw/pulld/commit/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9): all 27 changed files. Tests not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Codex · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
