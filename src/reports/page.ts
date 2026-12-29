/**
 * The pages about pull requests, inside the local page.
 *
 * `REPORTS_SCRIPT` runs in the same function as the script of the service view, so it shares the token, `$`, `el` and
 * `api`. Text from GitHub goes in through `textContent` or `append`. Only `ln` makes a link, and only to GitHub.
 */
export const REPORTS_CSS = `
:root{--ln:#f4c224}:root[data-theme="light"]{--ln:#b8311b}
[hidden]{display:none!important}
.nav{max-width:1080px;margin:0 auto;padding:0 20px;display:flex;gap:4px;overflow-x:auto}
.nav a{display:inline-flex;align-items:center;min-height:44px;padding:0 12px;color:var(--mu);font-size:16px;font-weight:600;text-decoration:none;white-space:nowrap;border-bottom:3px solid transparent}
.nav a:hover{color:var(--tx)}.nav a[aria-current="page"]{color:var(--tx);border-color:var(--ac)}
a:focus-visible,summary:focus-visible{outline:2px solid var(--fc);outline-offset:2px;border-radius:4px}.nav a:focus-visible{outline-offset:-3px}
.sv{display:grid;gap:18px;min-width:0}
.rp{display:grid;gap:20px;min-width:0;font-size:16px;line-height:1.55;overflow-wrap:anywhere}.rp:empty{display:none}
.rp h2{margin:0;font-size:26px;line-height:1.25;font-weight:800;letter-spacing:-.02em}.rp h2:focus{outline:none}
.rp h3{margin:0 0 10px;font-size:19px;line-height:1.3;font-weight:750}.rp h4{margin:0;font-size:17px;line-height:1.4;font-weight:700}
.rp p{margin:0;max-width:68ch}.rp .hint{color:var(--mu);font-size:15px}.rp h3+.hint{margin:-6px 0 12px}
.rp a{color:var(--ln);text-underline-offset:3px}.rp .btn{min-height:44px;padding:0 16px;font-size:15px}
.rp ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.r-top{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:center;justify-content:space-between}.r-top>div{display:grid;gap:4px;min-width:0}
.r-tags{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center}
.r-tag{display:inline-flex;align-items:center;min-height:26px;padding:2px 10px;border-radius:999px;border:1px solid var(--bd2);font-size:14px;font-weight:600;color:var(--tx)}
.r-tag.er{border-color:transparent;background:var(--er-bg);color:var(--er)}.r-tag.wn{border-color:transparent;background:var(--wn-bg);color:var(--wn)}
.rp .r-link{display:inline-flex;align-items:center;min-height:44px}.r-links ul{display:flex;flex-wrap:wrap;gap:0 20px}
.r-dot{flex:0 0 12px;width:12px;height:12px;margin-top:7px;border-radius:999px;background:var(--mu)}.r-dot.clear{background:var(--ok)}.r-dot.look{background:var(--wn)}.r-dot.problems{background:var(--er)}
.rp a.r-row{display:grid;gap:8px;padding:14px 16px;border:1px solid var(--bd);border-radius:12px;background:var(--sf);color:var(--tx);text-decoration:none}.rp a.r-row:hover{border-color:var(--ac)}
.r-name,.r-more{color:var(--mu);font-size:15px}.r-more .wn{color:var(--wn);font-weight:700}.r-ans{display:flex;gap:10px;font-weight:700}
.r-box{display:grid;gap:10px;padding:18px 20px;border:1px solid var(--bd);border-radius:12px;background:var(--sf);min-width:0}
.r-box .r-ans{font-size:21px;line-height:1.35;font-weight:800}.r-box .r-ans .r-dot{margin-top:8px}
.r-note{padding:12px 16px;border-radius:12px;background:var(--wn-bg);min-width:0}.r-note code{display:block;margin-top:8px;font-size:14px;white-space:nowrap;overflow-x:auto}
.rp summary{display:inline-flex;align-items:center;gap:8px;min-height:44px;cursor:pointer;font-weight:600}.rp summary::before{content:"";width:7px;height:7px;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(-45deg);transition:transform .15s}.rp details[open]>summary::before{transform:rotate(45deg)}
.rp details>:not(summary){margin-bottom:10px}
.r-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}
.r-num{font-size:34px;line-height:1.15;font-weight:800;letter-spacing:-.02em}.r-num.none{font-size:22px;color:var(--mu)}
.r-tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.r-tiles b{display:block;font-size:28px;line-height:1.2;font-weight:800}
.r-pulls ul{gap:4px}.r-pulls li{display:grid}.r-pulls a{padding:10px 0 2px}
@media(max-width:767px){.nav{padding:0 8px}.r-grid{grid-template-columns:minmax(0,1fr)}.rp h2{font-size:23px}.r-box{padding:16px}.rp summary::before{transition:none}}
@media(prefers-reduced-motion:reduce){.rp summary::before{transition:none}}
`.trim()

export const REPORTS_NAV = '<nav class="nav" aria-label="Pages"><a href="#/" data-page="list">Pull requests</a><a href="#/stats" data-page="stats">Stats</a><a href="#/service" data-page="service">Service</a></nav>'

export const REPORTS_SCRIPT = String.raw`
var vr=$('view-reports'),vs=$('view-service'),repo=null,turn=0,opened=0,isFirst=true;
var COVERS={newest:'Newest commit reviewed.',older:'Newest commit not reviewed.',part:'Only a part was reviewed.',unnamed:'The comment names no commit.'};
var GROUPS=[['open','Open',''],['not checked','Not checked','No check says that these are fixed.'],['fixed','Fixed','A check on a later commit found these gone.'],['rejected','Rejected','A person said no to these.']];
function add(n){for(var i=1;i<arguments.length;i++)if(arguments[i])n.append(arguments[i]);return n}
function ln(text,url,cls){var ok=false;try{var u=new URL(url);ok=u.protocol==='https:'&&u.host==='github.com'}catch(_){}var n=el(ok?'a':'span',cls||'',text);if(ok){n.href=url;n.target='_blank';n.rel='noopener noreferrer'}return n}
function go(text,hash,cls){var n=el('a',cls||'',text);n.href=hash;return n}
function many(n,one){return n+' '+one+(n===1?'':'s')}
function day(iso){return new Date(iso).toLocaleDateString(undefined,{day:'numeric',month:'short'})}
function button(text,run){var b=el('button','btn',text);b.type='button';b.addEventListener('click',run);return b}
function heading(text){var h=el('h2','',text);h.tabIndex=-1;return h}
function block(title,hint){var s=el('section','');add(s,el('h3','',title),hint&&el('p','hint',hint));return s}
function tag(text,cls){return el('span','r-tag'+(cls?' '+cls:''),text)}
function answer(x){var n=el('div','r-ans');var d=el('span','r-dot '+x.tone);d.setAttribute('aria-hidden','true');return add(n,d,el('span','',x.answer))}
/** Long lists start short. The button says how many more there are. */
function limited(items,size,row){var ul=el('ul',''),wrap=el('div','');items.slice(0,size).forEach(function(x){ul.append(row(x))});wrap.append(ul);
  if(items.length>size){var b=button('Show all '+items.length,function(){items.slice(size).forEach(function(x){ul.append(row(x))});b.remove();var next=ul.children[size].querySelector('a');if(next)next.focus()});b.style.marginTop='10px';wrap.append(b)}
  return wrap}

function pullRow(p){
  var a=go('','#/pull/'+p.number,'r-row'),more=el('div','r-more');
  var open=[p.toFix&&many(p.toFix,'problem')+' to fix.',p.toCheck&&many(p.toCheck,'problem')+' to check.',p.optional&&many(p.optional,'smaller problem')+'.'].filter(Boolean);
  // Without a finished review, the answer says it already, and nobody knows what is open.
  if(p.covers!=='none')add(more,el('span',p.covers==='newest'?'':'wn',COVERS[p.covers]),' '+(open.join(' ')||(p.tone==='problems'?'':'No open problems.'))+' ');
  add(more,(p.draft?'Draft. ':'')+(p.mergedAt?'Merged '+day(p.mergedAt):'Changed '+day(p.updatedAt))+'.');
  return add(el('li',''),add(a,el('div','r-name','#'+p.number+' '+p.title),answer(p),more))}
function top(title,r){
  var line=el('p','hint');add(line,ln(r.repository,'https:'+'//github.com/'+r.repository),'. The last 30 days, read from GitHub at '+new Date(r.readAt).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'})+'.');
  return add(el('div','r-top'),add(el('div',''),heading(title),line),button('Read again',function(){show(true)}))}
function showList(r){
  add(vr,top('Pull requests',r));
  if(!r.complete)add(vr,el('p','r-note','This list is not complete. The repository has more pull requests or comments than this page reads.'));
  r.otherApps.forEach(function(app){add(vr,add(el('div','r-note'),el('p','',app.login+' also writes reviews here, on '+many(app.pulls,'pull request')+'. They do not count, because that App belongs to somebody else. If you trust it, start this page again with:'),el('code','','npx pulldemon ui --repo '+r.repository+' --bot-name "'+app.login+'"')))});
  [['open','Open'],['merged','Merged']].forEach(function(g){
    var items=r.pulls.filter(function(p){return p.state===g[0]});if(!items.length)return;
    add(vr,add(block(g[1]+' ('+items.length+')'),limited(items,20,pullRow)))});
  if(!r.pulls.length)add(vr,el('p','','No open or merged pull request has a Pulldemon review from the last 30 days. To review one, run: npx pulldemon review --pr <number> --post'));
  if(r.withoutReview)add(vr,el('p','hint',many(r.withoutReview,'other pull request')+(r.withoutReview===1?' has':' have')+' no review comment.'))}

function problemCard(x){
  var li=el('li','r-box'),more=x.group==='open'?li:el('details','');
  add(li,el('h4','',x.title));
  if(x.group==='open')add(li,add(el('div','r-tags'),tag(x.kind,x.kind==='Fix before you merge'?'er':x.kind==='Not confirmed'?'wn':'')));
  if(x.commit)add(li,add(el('p',''),'Fixed. Checked on commit ',ln(x.commit.text,x.commit.url),'.'));
  if(x.note)add(li,el('p','',x.note));
  if(x.group!=='open'&&(x.why||x.fix||x.place))add(li,add(more,el('summary','','What it was')));
  if(x.place)add(more,add(el('p',''),el('strong','','Where: '),ln(x.place.text,x.place.url)));
  if(x.why)add(more,add(el('p',''),el('strong','','Why: '),x.why));
  if(x.fix)add(more,add(el('p',''),el('strong','',x.group==='open'?'Fix: ':'The fix we asked for: '),x.fix));
  return li}
function covers(r){
  var p=el('p','');
  if(r.covers==='newest')return add(p,'The newest commit ',ln(r.newest.text,r.newest.url),' was reviewed.');
  if(r.covers==='older')return add(p,'The newest commit ',ln(r.newest.text,r.newest.url),' was not reviewed. This report is about ',ln(r.reviewed.text,r.reviewed.url),'.');
  if(r.covers==='part')return add(p,'The review read only a part of the change.');
  if(r.covers==='unnamed')return add(p,'The comment does not say which commit was reviewed.');
  return r.commentUrl?add(p,'No review of this pull request has finished.'):null}
function showReport(r){
  var state=r.state==='merged'?'Merged '+day(r.mergedAt):r.state==='closed'?'Closed':r.draft?'Draft':'Open';
  add(vr,add(el('p',''),go('All pull requests','#/','r-link')),add(el('div',''),heading(r.title),el('p','hint','#'+r.number+' in '+r.repository)));
  add(vr,add(el('div','r-tags'),tag(state),ln('Open it on GitHub',r.url,'r-link')));
  add(vr,add(el('div','r-box'),answer(r),covers(r),r.about&&add(el('p',''),el('strong','','What it does: '),r.about)));
  GROUPS.forEach(function(g){
    var items=r.problems.filter(function(x){return x.group===g[0]});if(!items.length)return;
    add(vr,add(block(g[1]+' ('+items.length+')',g[2]),limited(items,20,problemCard)))});
  if(!r.problems.length&&r.covers!=='none')add(vr,add(block('Problems'),el('p','','The last review stored no problem.')));
  if(r.others.length)add(vr,add(block('From other reviewers ('+r.others.length+')','These are fixed. Our comment does not store the ones that are still open.'),limited(r.others,20,function(x){
    var li=el('li','');add(li,el('span','',x.title+' '),ln(x.author,x.url));if(x.commit)add(li,'. Checked on ',ln(x.commit.text,x.commit.url));return li})));
  var checks=add(block('Checks on the newest commit'),el('p','',r.checks.text));
  if(r.checks.failed.length)add(checks,limited(r.checks.failed,10,function(c){return add(el('li',''),ln(c.text,c.url,c.url?'r-link':''))}));checks.classList.add('r-links');
  add(vr,checks);
  if(r.read.length){var read=block('What was read');r.read.forEach(function(x){add(read,el('p','',x))});add(vr,read)}
  if(r.gaps.length){var gaps=block('What is missing here');r.gaps.forEach(function(x){add(gaps,el('p','',x))});add(vr,gaps)}
  if(r.runUrl||r.commentUrl){var run=block('The run');if(r.runUrl)add(run,add(el('p',''),ln('Open the log of this review',r.runUrl,'r-link')));if(r.commentUrl)add(run,add(el('p',''),ln('Open the comment',r.commentUrl,'r-link')));add(vr,run)}}

function statCard(title,stat,sentence,tiles){
  var c=el('section','r-box');add(c,el('h3','',title));
  if(stat.missing)add(c,el('p','r-num none','Not enough data'),el('p','',stat.missing));
  else if(tiles)add(c,stat.parts.reduce(function(t,p){return add(t,add(el('div',''),el('b','',String(p.count)),p.label))},el('div','r-tiles')),el('p','',sentence));
  else if(stat.atLeast&&!stat.count)add(c,el('p','r-num','None found'));
  else add(c,el('p','r-num',(stat.atLeast?'At least ':'')+stat.count+' of '+stat.of),el('p','',sentence));
  stat.notes.forEach(function(x){add(c,el('p','hint',x))});
  stat.parts.forEach(function(p){if(!p.pulls.length)return;
    var list=limited(p.pulls,20,function(x){return add(el('li',''),go('#'+x.number+' '+x.title,'#/pull/'+x.number),x.note&&el('span','hint',x.note))});list.className='r-pulls';
    add(c,add(el('details',''),el('summary','',p.label+': '+many(p.pulls.length,'pull request')),list))});
  return c}
function showStats(r){
  var s=r.stats;add(vr,top('Stats',r));
  add(vr,el('p','',s.merged===undefined?'These numbers are only about merged pull requests.':many(s.merged,'pull request')+' merged in this time. The numbers below are about '+(s.merged===1?'that one.':'those.')));
  add(vr,add(el('div','r-grid'),
    statCard('Was the last commit reviewed?',s.reviewed,'merged pull requests had a review of their last commit. That is '+Math.round(100*s.reviewed.count/s.reviewed.of)+'%.'),
    statCard('What happened to the problems?',s.problems,'From '+many(s.problems.of||0,'review')+'. Small notes are not stored, so they do not count.',true),
    statCard('Did a serious problem get merged?',s.openAtMerge,'merged with an open serious problem, as the review of the last commit saw it.'),
    statCard('Did a merge need a later fix?',s.laterFix,'merged pull requests needed a later fix or a revert.')))}

// Without the navigation, the server has no reports.
function pageOf(hash){if(!document.querySelector('.nav'))return{name:'service'};var m=/^#\/pull\/(\d{1,9})$/.exec(hash);return m?{name:'pull',number:Number(m[1])}:{name:hash==='#/stats'?'stats':hash==='#/service'?'service':'list'}}
function say(title,text,action){vr.textContent='';var p=el('p','',text);p.setAttribute('role','status');add(vr,heading(title),p,action)}
function show(fresh){
  var page=pageOf(location.hash),mine=++turn,isService=page.name==='service';
  document.querySelectorAll('.nav a').forEach(function(a){if(a.dataset.page===(page.name==='pull'?'list':page.name))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current')});
  document.querySelectorAll('[data-service]').forEach(function(n){n.hidden=!isService});
  vs.hidden=!isService;vr.hidden=isService;
  document.title='Pulldemon: '+(page.name==='pull'?'#'+page.number:page.name==='stats'?'stats':isService?'service':'pull requests');
  if(isService)return;
  if(!tok){say('This page is locked','Open the link that pulldemon ui printed, or paste its token below.');return}
  var done=function(data){
    if(mine!==turn)return;
    vr.textContent='';
    if(page.name==='pull'){opened=page.number;document.title='Pulldemon: #'+page.number+' '+data.title;showReport(data)}
    else{repo=data;(page.name==='stats'?showStats:showList)(data)}
    var back=page.name==='list'&&opened?vr.querySelector('a[href="#/pull/'+opened+'"]'):null;
    if(!isFirst){if(back)back.focus();else{window.scrollTo(0,0);vr.querySelector('h2').focus()}}
    isFirst=false;if(page.name==='list')opened=0};
  if(page.name!=='pull'&&repo&&!fresh){done(repo);return}
  say('Reading GitHub','This can take a few seconds.');vr.setAttribute('aria-busy','true');
  api(page.name==='pull'?'/api/reports/'+page.number:'/api/reports'+(fresh?'?fresh=1':'')).then(function(r){return r.json().then(function(x){if(r.status===401){clearTok();return}if(!r.ok)throw new Error(x.error);done(x)})})
    .catch(function(e){if(mine!==turn)return;say('We could not read this',e.message,add(el('p',''),button('Try again',function(){show(true)})));if(!isFirst)vr.querySelector('h2').focus();isFirst=false})
    .finally(function(){if(mine===turn)vr.removeAttribute('aria-busy')})}
window.addEventListener('hashchange',function(){show()});
`.trim()
