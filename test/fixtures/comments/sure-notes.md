🟡 **Please look at the smaller problems below. No blocking problems found.**

The reviewer is sure about some of them.

**A signed brand name is printed without a check for secrets.**  
The name comes from the license, and the comment prints it as it is. See [`review-format.ts:693`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/review-format.ts#L693).  
**Fix:** Run it through the same filter as the rest of the comment.

**Review comments are matched by display name, not by the App's login.**  
Two Apps can have the same display name, so one could edit the comment of the other. See [`types.ts:172`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/publisher/types.ts#L172).  
**Fix:** Compare the login of the App.

**After you switch Apps, old reviews stay on open pull requests.**  
The new App cannot edit the comments of the old one. See [`pulld-review.yml:39`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L39).  
**Fix:** Hide the old comments once.

**This change:** Reviews now come from one GitHub App with the Pulld name and logo.  
Reviewed [`96dd35d`](https://github.com/harlan-zw/pulld/commit/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9): all 27 changed files. Tests not run.

<details><summary>1 more</summary>

- Mentions do not use the new App's ID and name. See [`pulld-review.yml:37`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L37).

</details>

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Codex · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
