function findPlayer() {
  let best = null;
  let score = 0;
  function scan(root) {
    for (const element of root.querySelectorAll("video,audio")) {
      if (!(element instanceof HTMLMediaElement) || !element.isConnected) continue;
      if (element.closest(".ad-showing, .ad-interrupting")) continue;
      const area = element.clientWidth * element.clientHeight;
      const weight = (element.paused ? 0 : 1e8) + (element.tagName === "VIDEO" ? area : 1) +
        (element.readyState ? 10 : 0);
      if (weight > score) {
        best = element;
        score = weight;
      }
    }
    if (!best) {
      for (const node of root.querySelectorAll("*")) if (node.shadowRoot) scan(node.shadowRoot);
    }
  }
  scan(document);
  globalThis.watchroomCandidate = best;
  if (best) return {score, time:best.currentTime, paused:best.paused, rate:best.playbackRate};
}

function bindPlayer(token, initial, host) {
  const media = globalThis.watchroomCandidate;
  if (!media?.isConnected) return false;
  const old = globalThis.watchroomBinding;
  if (old?.media === media && old.token === token) {
    old.refresh();
    return true;
  }
  old?.close();
  const events = new AbortController();
  const state = () => ({time:media.currentTime, paused:media.paused, rate:media.playbackRate});
  let expire;
  const expected = new Map();
  let latest = initial;
  const binding = {
    token, media,
    refresh() {
      clearTimeout(expire);
      expire = setTimeout(binding.close, 12000);
    },
    close() {
      clearTimeout(expire);
      events.abort();
      chrome.runtime.onMessage.removeListener(receive);
      if (globalThis.watchroomBinding === binding) delete globalThis.watchroomBinding;
    }
  };
  function report(kind) {
    chrome.runtime.sendMessage({token, kind, state:state()}).catch(binding.close);
  }
  async function apply(target, driftOnly) {
    try {
      if (!media.readyState || media.closest(".ad-showing, .ad-interrupting")) return;
      if (target.paused && !media.paused) {
        expected.set("pause",true);
        media.pause();
      }
      if (Number.isFinite(media.duration) && Math.abs(media.currentTime - target.time) > (driftOnly ? 1.4 : 0.15)) {
        const time = Math.min(media.duration,target.time);
        expected.set("seeked",time);
        media.currentTime = time;
      }
      if (media.playbackRate !== target.rate) {
        expected.set("ratechange",target.rate);
        media.playbackRate = target.rate;
      }
      if (!target.paused && media.paused) {
        expected.set("play",true);
        await media.play();
      }
    } catch {
      expected.clear();
      report("blocked");
    }
  }
  function receive(msg) {
    if (msg.token !== token) return;
    if (msg.kind === "unlink") binding.close();
    if (msg.kind === "apply") {
      latest = msg.state;
      if (media.readyState >= 1) apply(latest, msg.driftOnly);
    }
    if (host && msg.kind === "sample" && media.readyState >= 1) report("sample");
  }
  for (const type of ["play","pause","seeked","ratechange"]) {
    media.addEventListener(type, () => {
      if (media.closest(".ad-showing, .ad-interrupting") || media.readyState < 1) return;
      const value = expected.get(type);
      expected.delete(type);
      if (value === true || type === "seeked" && Math.abs(value-media.currentTime) < 0.6 ||
          type === "ratechange" && value === media.playbackRate) return;
      if (!media.isConnected || media.seeking && type !== "pause" && type !== "play") return;
      if (type === "pause" && !media.paused || type === "play" && media.paused) return;
      report("control");
    }, {signal:events.signal});
  }
  globalThis.watchroomBinding = binding;
  binding.refresh();
  chrome.runtime.onMessage.addListener(receive);
  if (initial && !host && media.readyState >= 1) apply(initial);
  else if (!host) media.addEventListener("loadedmetadata", () => { if (latest) apply(latest); }, {once:true,signal:events.signal});
  else if (host && media.readyState >= 1) report("control");
  return true;
}

let selected = Number(new URLSearchParams(location.search).get("tab"));
let linked;
let sampleAt = 0;

function tellPlayer(target, kind, state, driftOnly) {
  if (!target?.documentId) return;
  chrome.tabs.sendMessage(target.tab, {kind, token:target.token, state, driftOnly},
    {documentId:target.documentId}).catch(() => {});
}

function unlink() {
  const last = linked;
  linked = null;
  tellPlayer(last,"unlink");
}

function linkTab(tab, url) {
  unlink();
  linked = {tab, url, token:session.source.token};
  drawWatch();
  probe(linked);
}

async function scanTab(tab) {
  const frames = await chrome.scripting.executeScript({
    target:{tabId:tab, allFrames:true}, func:findPlayer
  });
  return frames.filter(f => f.result).sort((a,b) => b.result.score - a.result.score)[0];
}

async function probe(target) {
  if (!target || target.busy) return;
  target.busy = true;
  try {
    const tab = await chrome.tabs.get(target.tab);
    if (target !== linked) return;
    if (tab.status === "loading") {
      target.documentId = null;
      return;
    }
    if (!tab.url) throw new Error();
    if (!samePage(tab.url,target.url)) {
      if (session.host && videoKey(target.url) && videoKey(tab.url)) {
        session.setSource("sync",tab.url,null);
        linkTab(tab.id,tab.url);
        return;
      }
      unlink();
      if (session.host) session.setSource("idle");
      else drawWatch();
      notify("The page changed. Select the video tab and sync it again.");
      return;
    }
    const frame = await scanTab(target.tab);
    if (target !== linked) return;
    if (target.documentId && target.documentId !== frame?.documentId) tellPlayer(target,"unlink");
    target.documentId = frame?.documentId;
    if (frame) {
      const source = session.source;
      const [bound] = await chrome.scripting.executeScript({
        target:{tabId:target.tab,documentIds:[frame.documentId]},
        func:bindPlayer, args:[target.token, source.state || null, session.host]
      });
      if (!bound?.result) target.documentId = null;
      if (target !== linked) return;
      if (session?.host && Date.now() - sampleAt > 3000) {
        sampleAt = Date.now();
        tellPlayer(target,"sample");
      }
    }
    target.failed = false;
  } catch {
    target.failed = true;
    target.documentId = null;
  } finally {
    target.busy = false;
    if (target === linked) drawWatch();
  }
}
chrome.tabs.onUpdated.addListener((id,change) => {
  if (id === linked?.tab && change.status === "complete") probe(linked);
});
setInterval(() => probe(linked), 1600);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.select && !sender.tab) {
    selected = msg.select;
    if (!session) previewPage();
    if (session?.ready) {
      if (!session.host && linked?.failed && session.source?.mode === "sync") {
        const target = linked;
        chrome.tabs.get(selected).then(tab => {
          if (target === linked && samePage(tab.url,target.url)) linkTab(tab.id,tab.url);
        }).catch(() => {});
        return;
      }
      drawWatch();
      notify("Tab selected. " + (session.host ? "Use Share link & sync to share it." : "Use Sync this tab to link it."));
    }
    return;
  }
  if (!linked || sender.tab?.id !== linked.tab || sender.documentId !== linked.documentId ||
      msg.token !== linked.token || !session?.ready) return;
  if (msg.kind === "blocked") {
    linked.blocked = true;
    drawWatch();
    return;
  }
  if (msg.kind === "control") linked.blocked = false;
  if (!validState(msg.state)) return;
  if (msg.kind === "sample" && session.host) {
    session.source.state = msg.state;
    session.broadcast({type:"sample",token:linked.token,state:msg.state});
  }
  if (msg.kind === "control") session.send({type:"control",token:linked.token,state:msg.state});
});

chrome.tabs.onRemoved.addListener(id => {
  if (linked?.tab !== id) return;
  unlink();
  if (session?.host) session.setSource("idle");
  else drawWatch();
});

function sourceChanged() {
  unlink();
  const room = session;
  const source = room.source;
  if (room.opening !== source) room.opening = null;
  if (!room.host && source.mode === "sync") openShared(room,source);
  if (session.source.mode !== "live") session.dropCalls(null,"tab",true);
  drawWatch();
}

function playback(state, driftOnly = false) {
  tellPlayer(linked,"apply",state,driftOnly);
  drawWatch();
}

let previewTab;
let previewId = 0;

function videoKey(value) {
  const url = safeLink(value);
  if (!url) return;
  const site = url.hostname.replace(/^(www\.|m\.)/,"");
  if (site === "youtu.be") return url.pathname.split("/")[1];
  if (site !== "youtube.com") return;
  return url.pathname === "/watch" ? url.searchParams.get("v") :
    url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1];
}

function samePage(a,b) {
  if (a === b) return true;
  const video = videoKey(a);
  return !!video && video === videoKey(b);
}

function autoLink(url) {
  if (!url || url.href.length > 8192 || url.port || url.hostname.startsWith("[")) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/,"");
  if (!host.includes(".") || /(^|\.)(localhost|internal|local|home|lan|test|invalid|onion)$/.test(host)) return false;
  return !/^\d+\.\d+\.\d+\.\d+$/.test(host);
}

async function previewPage() {
  const current = ++previewId;
  const tab = selected;
  previewTab = null;
  $("preview").hidden = true;
  $("createLabel").textContent = "Create room";
  try {
    const info = await chrome.tabs.get(tab);
    const url = safeLink(info.url);
    if (!url) return;
    if (!videoKey(url.href) && !(await scanTab(tab))) return;
    if (session || current !== previewId) return;
    previewTab = {tab,url:url.href};
    $("createLabel").textContent = "Create & sync";
    $("preview").textContent = "Shares the full page link from " + url.host + " with your room.";
    $("preview").hidden = false;
  } catch {}
}

async function openShared(room,source,manual = false) {
  const url = safeLink(source.link);
  if (!url || room.closed || room.source !== source || room.opening || linked) return;
  if (!manual && (!autoLink(url) || !room.autoOpen)) return;
  if (!manual && room.lastOpened && Date.now()-room.lastOpened < 3000) {
    notify("The host changed the link again. Use Open & sync to follow.");
    return;
  }
  room.lastOpened = Date.now();
  room.opening = source;
  drawWatch();
  try {
    const win = await chrome.windows.getLastFocused({windowTypes:["normal"]}).catch(() => null);
    if (room.closed || room.source !== source) return;
    const tab = await chrome.tabs.create({windowId:win?.id, url:url.href, active:true});
    if (room.closed || room.source !== source || linked) return;
    selected = tab.id;
    linkTab(tab.id,url.href);
  } catch {
    if (!room.closed) notify("Couldn’t open the shared link. Try Open & sync.");
  } finally {
    if (room.opening === source) room.opening = null;
    if (!room.closed) drawWatch();
  }
}

$("follow").onclick = () => openShared(session,session.source,true);
$("enable").onclick = async () => {
  const target = linked;
  if (!target) return;
  const url = safeLink(target.url);
  try {
    const allowed = await chrome.permissions.request({origins:[url.protocol+"//"+url.hostname+"/*"]});
    if (allowed && target === linked) {
      await probe(target);
      return;
    }
  } catch {}
  notify("Click Watchroom on the opened video tab to enable sync for just this tab.");
};

async function sharePage(room, choice) {
  const tab = choice?.tab ?? selected;
  const original = room.source;
  try {
    const info = await chrome.tabs.get(tab);
    const url = safeLink(info.url);
    if (!url || choice && choice.url !== url.href) throw Error();
    const frame = await scanTab(tab);
    if (room.closed || original !== room.source || room.stream) return;
    const state = frame?.result;
    room.setSource("sync",url.href,validState(state) ? state : null);
    linkTab(tab,url.href);
  } catch {
    if (!room.closed) notify("Click Watchroom on your video tab and select Share link & sync.");
  }
}

$("sync").onclick = () => sharePage(session);
previewPage();

$("attach").onclick = async () => {
  const room = session;
  const source = room.source;
  try {
    const info = await chrome.tabs.get(selected);
    if (!safeLink(info.url)) throw Error();
    await scanTab(selected);
    if (!room.closed && room.source === source) linkTab(info.id,info.url);
  } catch {
    notify("Click Watchroom in the toolbar on your video page first.");
  }
};

$("toggle").onclick = () => {
  const source = session.source;
  const state = {...source.state, paused:!source.state.paused};
  tellPlayer(linked,"apply",state);
  session.send({type:"control",token:source.token,state});
};
$("stop").onclick = () => {
  if (session.stream) session.stopLocal("tab");
  else session.setSource("idle");
};
$("detach").onclick = () => {
  unlink();
  drawWatch();
};
