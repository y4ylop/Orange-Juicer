function findPlayer() {
  let best = null;
  let score = 0;
  function scan(root) {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) scan(element.shadowRoot);
      if (!(element instanceof HTMLMediaElement) || !element.isConnected) continue;
      const area = element.clientWidth * element.clientHeight;
      const weight = (element.paused ? 0 : 1e8) + (element.tagName === "VIDEO" ? area : 1) +
        (element.readyState ? 10 : 0);
      if (weight > score) {
        best = element;
        score = weight;
      }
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
      if (target.paused && !media.paused) {
        expected.set("pause",true);
        media.pause();
      }
      if (Number.isFinite(media.duration) && Math.abs(media.currentTime - target.time) > (driftOnly ? 1.6 : 0.35)) {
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
    if (msg.kind === "apply") apply(msg.state, msg.driftOnly);
    if (host && msg.kind === "sample" && media.readyState >= 1) report("sample");
  }
  for (const type of ["play","pause","seeked","ratechange"]) {
    media.addEventListener(type, () => {
      const value = expected.get(type);
      expected.delete(type);
      if (value === true || type === "seeked" && Math.abs(value-media.currentTime) < 0.6 ||
          type === "ratechange" && value === media.playbackRate) return;
      if (!media.isConnected || media.seeking) return;
      if (type === "pause" && !media.paused || type === "play" && media.paused) return;
      report("control");
    }, {signal:events.signal});
  }
  globalThis.watchroomBinding = binding;
  binding.refresh();
  chrome.runtime.onMessage.addListener(receive);
  if (initial && media.readyState >= 1) apply(initial);
  else if (initial) media.addEventListener("loadedmetadata", () => apply(initial), {once:true,signal:events.signal});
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
    if (target !== linked || tab.status === "loading") return;
    if (tab.url && tab.url !== target.url) {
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
      if (session?.host && Date.now() - sampleAt > 4500) {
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
setInterval(() => probe(linked), 2200);

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.select && !sender.tab) {
    selected = msg.select;
    if (session?.ready) {
      drawWatch();
      notify("Tab selected. " + (session.host ? "Use Share link & sync to share it." : "Use Sync this tab to link it."));
    }
    return;
  }
  if (!linked || sender.tab?.id !== linked.tab || sender.documentId !== linked.documentId ||
      msg.token !== linked.token || !session?.ready) return;
  if (msg.kind === "blocked") return notify("Press play in the website’s player to allow playback.");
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
  if (session.source.mode !== "live") session.dropCalls(null,"tab",true);
  drawWatch();
}

function playback(state, driftOnly = false) {
  tellPlayer(linked,"apply",state,driftOnly);
  drawWatch();
}

$("sync").onclick = async () => {
  const room = session;
  const tab = selected;
  try {
    const info = await chrome.tabs.get(tab);
    const url = safeLink(info.url);
    if (!url) throw Error();
    const frame = await scanTab(tab);
    const state = frame?.result;
    if (room.closed) return;
    room.setSource("sync",url.href,validState(state) ? state : null);
    linkTab(tab,url.href);
  } catch {
    notify("Click Watchroom in the toolbar on a regular video webpage first.");
  }
};

$("follow").onclick = async () => {
  const room = session;
  const source = room.source;
  const url = safeLink(source.link);
  try {
    const allowed = await chrome.permissions.request({origins:[url.protocol + "//" + url.hostname + "/*"]});
    if (room.closed || source !== room.source) return;
    const browser = await chrome.windows.getLastFocused({windowTypes:["normal"]});
    const tab = await chrome.tabs.create({windowId:browser.id, url:url.href});
    selected = tab.id;
    if (allowed) linkTab(tab.id,url.href);
    else notify("Click the extension on the opened tab, then Sync this tab.");
  } catch {
    notify("Open the site yourself, click Watchroom there and select Sync this tab.");
  }
};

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
