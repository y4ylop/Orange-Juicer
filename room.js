const $ = id => document.getElementById(id);
let session;
let noticeTimer;

function notify(text) {
  clearTimeout(noticeTimer);
  $("notice").textContent = text;
  $("notice").hidden = false;
  noticeTimer = setTimeout(() => $("notice").hidden = true, 4800);
}

chrome.storage.local.get("name").then(data => {
  if (!$("name").value) $("name").value = data.name || "";
});
function joining(stage,seconds) {
  $("status").textContent = stage + " · " + seconds + "s / 20s";
  $("cancel").hidden = false;
}

$("cancel").onclick = () => session?.end("Connection cancelled. You can retry.");

$("entry").onsubmit = e => {
  e.preventDefault();
  if (session) return;
  const name = $("name").value.trim();
  const join = e.submitter === $("join") || (e.submitter !== $("create") && !!$("code").value.trim());
  const code = join ? $("code").value.toUpperCase().replace(/[\s-]/g,"") : "";
  if (!name) return $("name").focus();
  if (join && (code.length !== 12 || [...code].some(c => !alphabet.includes(c)))) {
    $("status").textContent = "Enter the 12-character code from your host.";
    return;
  }
  $("status").textContent = join ? "Joining room…" : "Creating room…";
  $("create").disabled = $("join").disabled = true;
  chrome.storage.local.set({name});
  try {
    joining(join ? "Finding room" : "Creating room",0);
    session = new Room(name,code);
    if (!join) session.sharing = previewTab;
    session.autoOpen = $("autoOpen").checked;
    session.start();
  } catch {
    const reason = "Couldn’t start. Reload the extension and try again.";
    if (session) session.end(reason);
    else exitRoom(reason);
  }
};
$("name").onkeydown = e => {
  if (e.key === "Enter" && $("code").value.trim()) {
    e.preventDefault();
    $("join").click();
  }
};
$("code").onkeydown = e => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("join").click();
  }
};
$("leave").onclick = () => session?.end();
window.addEventListener("pagehide", () => session?.end());

function enterRoom() {
  $("cancel").hidden = true;
  $("lobby").hidden = true;
  $("room").hidden = $("leave").hidden = false;
  $("key").textContent = session.code.match(/.{4}/g).join("-");
  $("log").replaceChildren();
  $("code").value = "";
  $("join").textContent = "Join";
  eventLine(session.host ? "Room created · Copy the code to invite friends" : "You joined the room");
  if (!session.host && !session.directReady) eventLine("Connected via encrypted relay");
  drawWatch();
}

function exitRoom(reason) {
  $("cancel").hidden = true;
  unlink();
  session = null;
  previewPage();
  $("room").hidden = $("leave").hidden = $("listen").hidden = $("notice").hidden = true;
  $("lobby").hidden = $("create").disabled = $("join").disabled = false;
  $("log").replaceChildren();
  $("message").value = "";
  $("status").textContent = reason;
  $("join").textContent = reason && $("code").value ? "Retry" : "Join";
}

$("invite").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("key").textContent);
    notify("Room code copied");
  } catch {
    const selection = window.getSelection();
    selection.selectAllChildren($("key"));
    notify("Press Ctrl+C or ⌘C to copy.");
  }
};

function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  const use = document.createElementNS(svg.namespaceURI,"use");
  use.setAttribute("href","#" + id);
  svg.append(use);
  return svg;
}

function avatar(member) {
  const badge = document.createElement("b");
  badge.className = "avatar";
  badge.textContent = Array.from(member.name)[0]?.toUpperCase();
  const palette = ["#cfbaff","#cffa86","#fca9bd","#93d9ff","#ffbd91","#84e6d3","#fddc85","#adb4ff"];
  badge.style.background = palette[session.members.indexOf(member) % palette.length];
  return badge;
}

function people() {
  $("count").textContent = "Watching · " + session.members.length + " / 8";
  $("people").replaceChildren();
  session.audio.chips.clear();
  for (const m of session.members) {
    const chip = document.createElement("div");
    chip.className = "person";
    const name = document.createElement("span");
    name.textContent = m.name + (m.id === session.id ? " (you)" : "");
    const sound = icon(m.voice ? "mic" : "mute");
    if (m.voice) sound.classList.add("live");
    chip.title = m.name + (m.id === session.owner ? " · Host" : "");
    session.audio.chips.set(m.id,chip);
    chip.append(avatar(m),name,sound);
    $("people").append(chip);
  }
  const active = !!session.mic;
  $("voice").classList.toggle("live",active);
  $("voice").replaceChildren(icon(active ? "mic":"mute"),active ? "Mic on" : "Mic off");
  $("voice").setAttribute("aria-pressed",String(active));
  $("voice").title = active ? "Mute microphone" : "Enable microphone";
}

function drawWatch() {
  if (!session?.ready) return;
  const {host,source} = session;
  const sync = source?.mode === "sync";
  const live = source?.mode === "live";
  const idle = !sync && !live;
  const ready = linked?.documentId && source?.state;
  $("sync").hidden = !(host && (idle || sync && (!linked || linked.tab !== selected)));
  $("stream").hidden = !host || live || !!linked?.documentId;
  $("follow").hidden = $("attach").hidden = host || !sync || !!linked || !!session.opening;
  $("enable").hidden = host || !sync || !linked?.failed;
  $("detach").hidden = host || !linked;
  $("stop").hidden = !host || idle;
  $("toggle").hidden = !ready;
  if (ready) {
    const paused = source.state.paused;
    $("toggle").replaceChildren(icon(paused ? "play":"pause"),paused ? "Play" : "Pause");
  }
  $("source").textContent = sync ? safeLink(source.link).host : live ? "Live tab stream" :
    host ? "Choose how to watch" : "Waiting for the host";
  $("details").textContent = idle ? (host ? "Sync shares the selected page’s full URL. Streaming shares the tab you choose." :
    "You’re in. The host needs to select a video and share it.") :
    live ? (host ? "You’re sharing a tab. Control playback on the original page." :
      $("viewer").srcObject ? "The host controls playback." : "Connecting to the host’s tab…") :
    session.opening ? "Opening the host’s page…" :
    linked?.failed ? "Click Enable sync for this site or click Watchroom in the opened video tab." :
    linked?.blocked ? "Click Play in the video tab once to allow playback." :
    linked?.documentId ? "Synced · Everyone can play, pause or seek." :
    linked ? "Waiting for a player. Start the video on the page." :
    host ? "Choose a video page with the toolbar icon to resume sync." :
    "Open the shared link or click Watchroom on your own copy of the video.";
}

function appendLine(row) {
  const log = $("log");
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 32;
  if (log.childElementCount >= 200) log.firstElementChild.remove();
  log.append(row);
  if (atEnd) log.scrollTop = log.scrollHeight;
}

function eventLine(text) {
  const row = document.createElement("div");
  row.className = "event";
  row.textContent = text;
  appendLine(row);
}

function post(member,text) {
  const row = document.createElement("div");
  row.className = "post";
  const body = document.createElement("div");
  const author = document.createElement("b");
  author.textContent = member.name;
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});
  body.append(author,time,document.createElement("br"),text);
  row.append(avatar(member),body);
  appendLine(row);
}

$("compose").onsubmit = e => {
  e.preventDefault();
  const text = $("message").value.trim();
  if (text) session.send({type:"chat",text});
  $("message").value = "";
  $("message").focus();
};

$("voice").onclick = async () => {
  const room = session;
  if (!room || room.closed) return;
  if (room.mic) return room.audio.stop();
  $("voice").disabled = true;
  try {
    await room.audio.start();
  } catch (err) {
    if (room.closed) return;
    room.audio.stop();
    const reason = {
      NotAllowedError:"Allow Watchroom to use your microphone in the browser, then try again.",
      NotFoundError:"No microphone found. Connect a microphone and try again.",
      NotReadableError:"Microphone busy or disconnected. Check your system’s input settings.",
      NotSupportedError:"Voice requires Opus support. Update Chrome or Helium."
    };
    notify(reason[err.name] || "Couldn’t start your mic. Check your audio input and reload Watchroom.");
  } finally {
    $("voice").disabled = false;
  }
};

$("stream").onclick = async () => {
  const room = session;
  $("stream").disabled = true;
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video:{displaySurface:"browser",frameRate:{ideal:24,max:30},width:{ideal:1280}},
      audio:true, preferCurrentTab:false, selfBrowserSurface:"exclude", systemAudio:"exclude"
    });
    if (stream.getVideoTracks()[0].getSettings().displaySurface !== "browser") {
      stream.getTracks().forEach(t => t.stop());
      return notify("Choose a Chrome tab to stream.");
    }
    room.startLocal("tab",stream);
  } catch {
    notify("Tab sharing cancelled or unavailable.");
  } finally {
    $("stream").disabled = false;
  }
};
$("listen").onclick = async () => {
  const room = session;
  room.audio.resume();
  if ($("viewer").srcObject) {
    try {
      await $("viewer").play();
      room.videoBlocked = false;
    } catch {
      room.videoBlocked = true;
    }
  }
  room.audio.soundPrompt();
};
$("viewer").onplaying = () => {
  if (!session) return;
  session.videoBlocked = false;
  session.audio.soundPrompt();
  drawWatch();
};
