const page = chrome.runtime.getURL("room.html");

async function openRoom(tab) {
  const rooms = await chrome.runtime.getContexts({contextTypes:["TAB"]});
  const existing = rooms.find(ctx => ctx.documentUrl?.startsWith(page));
  if (existing) {
    await chrome.runtime.sendMessage({select: tab.id}).catch(() => {});
    await chrome.windows.update(existing.windowId, {focused: true});
    await chrome.tabs.update(existing.tabId, {active: true});
    return;
  }
  await chrome.windows.create({
    type: "popup", width: 418, height: 760,
    url: page + "?tab=" + tab.id
  });
}

let opening = Promise.resolve();
chrome.action.onClicked.addListener(tab => {
  opening = opening.then(() => openRoom(tab)).catch(console.error);
});
