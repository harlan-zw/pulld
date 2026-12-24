🔴 **Fix 1 problem before you merge.**

**After this merges, the website's deploy check will fail every time.**  
`deploy-website.yml:99` looks for the old heading `pulldemon / pulld (/raw)`. This change renames it to `Pulldemon /raw`. See [`_RawSpecView.vue:26`](https://github.com/harlan-zw/pulld/blob/9a38d07af893ac7a72a2351b871d335cf790ddca/website/app/pages/_RawSpecView.vue#L26).  
**Fix:** Look for `Pulldemon /raw` on line 99.  
Still there as of [`9a38d07`](https://github.com/harlan-zw/pulld/commit/9a38d07af893ac7a72a2351b871d335cf790ddca).

**This change:** The site now says Pulldemon everywhere. Commands and file paths stay the same.  
Reviewed [`9a38d07`](https://github.com/harlan-zw/pulld/commit/9a38d07af893ac7a72a2351b871d335cf790ddca): all 10 changed files. Tests not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Claude Opus 5.5 · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
