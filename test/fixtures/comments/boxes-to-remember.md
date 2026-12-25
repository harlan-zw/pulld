🟢 **No blocking problems found. 2 smaller problems.**

**Review comments are matched by display name, not by the App's login.**  
Two Apps can have the same display name, so one could edit the comment of the other. See [`types.ts:172`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/src/publisher/types.ts#L172).  
**Fix:** Compare the login of the App.
- [ ] Open an issue for this <!-- pulld:action:file-issue:0000000000000000000000000000000000000000000000000000000000000000 -->
- [ ] Dismiss <!-- pulld:action:dismiss:0000000000000000000000000000000000000000000000000000000000000000 -->

**After you switch Apps, old reviews stay on open pull requests.**  
The new App cannot edit the comments of the old one. See [`pulld-review.yml:39`](https://github.com/harlan-zw/pulld/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9/.github/workflows/pulld-review.yml#L39).  
**Fix:** Hide the old comments once.
- [ ] Open an issue for this <!-- pulld:action:file-issue:1111111111111111111111111111111111111111111111111111111111111111 -->
- [ ] Leave out remarks like this in this repository <!-- pulld:action:remember:1111111111111111111111111111111111111111111111111111111111111111 -->

**This change:** Reviews now come from one GitHub App with the Pulld name and logo.  
Reviewed [`96dd35d`](https://github.com/harlan-zw/pulld/commit/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9): all 27 changed files. Tests not run.

<details><summary>Left out 2 small remarks, because of earlier answers</summary>

- The getter has no "get" in its name. [Why](https://github.com/acme/app/pull/7#issuecomment-1)
- The timer runs twice. [Why](https://github.com/acme/app/pull/9#discussion_r2)

</details>

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Claude Opus 5.5 · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
