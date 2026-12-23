🔴 **Fix 1 problem before you merge.**

**After this merges, the website's deploy check will fail every time.**  
`deploy-website.yml:99` looks for the old heading `pulldemon / pulld (/raw)`. This change renames it to `Pulldemon /raw`. See [`_RawSpecView.vue:26`](https://github.com/harlan-zw/pulld/blob/7aacb9ccad937ae22b22f75d34e7633af71741fd/website/app/pages/_RawSpecView.vue#L26).  
**Fix:** Look for `Pulldemon /raw` on line 99.

**This change:** The site now says Pulldemon everywhere. Commands and file paths stay the same.  
Covers all 9 changed files at [`7aacb9c`](https://github.com/harlan-zw/pulld/commit/7aacb9ccad937ae22b22f75d34e7633af71741fd). Your tests were not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" alt="" align="absmiddle"> Pulldemon</a> with Claude Opus 5.5 · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
