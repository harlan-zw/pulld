🔴 **Fix 1 problem before you merge.**

**Anyone who can push a branch here can use the App's signing key.**  
A pull request can change the workflow that receives the key. The key also signs in to the App's other installations. See [`pulld-review.yml:39`](https://github.com/harlan-zw/pulld/blob/9a38d07af893ac7a72a2351b871d335cf790ddca/.github/workflows/pulld-review.yml#L39).  
**Fix:** Keep the key in a trusted publisher. Give pull requests a short-lived key for this repository only.

~~After this merges, the website's deploy check will fail every time.~~ Fixed as of [`9a38d07`](https://github.com/harlan-zw/pulld/commit/9a38d07af893ac7a72a2351b871d335cf790ddca). See [`_RawSpecView.vue:121`](https://github.com/harlan-zw/pulld/blob/9a38d07af893ac7a72a2351b871d335cf790ddca/website/app/pages/_RawSpecView.vue#L121).

**This change:** The site now says Pulldemon everywhere. Commands and file paths stay the same.  
Reviewed [`9a38d07`](https://github.com/harlan-zw/pulld/commit/9a38d07af893ac7a72a2351b871d335cf790ddca): all 10 changed files. Tests not run.

<sub>Automated review by <a href="https://pulld.dev"><img src="https://pulld.dev/brand/mark-color.svg" width="14" height="14" hspace="3" alt="" align="absmiddle">Pulldemon</a> with Claude Opus 5.5 · [logs](https://github.com/harlan-zw/pulld/actions/runs/49693563596) · [AI policy](https://harlanzw.com/blog/ai-in-open-source)</sub>
