'use strict';
// web/server/lib/userAgent.js - dependency-free User-Agent parsing
// for the GUI session list (0.2.10). A session shows the device it
// was opened from ("Windows PC · Chrome", "iPhone · Safari") when
// the browser sent a User-Agent; anything unparseable or missing
// renders as unknown — it never crashes and never blocks a login.
// Best effort only: User-Agent strings lie (every browser claims
// to be Mozilla/5.0), so the result is a hint for the user, not
// an identification. Pure functions, no I/O, node-testable
// (see tests/useragent-check.js).
//
// parseUserAgent(ua) -> { device, browser, os } — all strings,
// never null. device is the short label shown in the table
// ("Windows PC", "Mac", "iPhone", "Android Phone", "Linux PC",
// "Unknown device"); browser ("Chrome 139", "Firefox", "Safari",
// "Edge", "Unknown browser"); os ("Windows 10/11", "macOS 26",
// "Android 14", "iOS 18", "Linux", "Unknown OS").

function parseUserAgent(ua) {
  if (typeof ua !== 'string' || !ua) {
    return { device: 'Unknown device', browser: 'Unknown browser', os: 'Unknown OS' };
  }

  // Operating system first — it decides the device label too.
  let os = 'Unknown OS';
  let device = 'Unknown device';
  let m = ua.match(/Windows NT (\d+)\.(\d+)/);
  if (m) {
    // Windows 10 and 11 both report NT 10.0 — the User-Agent
    // cannot tell them apart, so the label says so.
    const major = Number(m[1]);
    os = major >= 10 ? 'Windows 10/11' : `Windows ${m[1]}`;
    device = 'Windows PC';
  } else if (/iPhone|iPad|iPod/.test(ua)) {
    const ver = ua.match(/OS (\d+)[_.](\d+)/);
    os = ver ? `iOS ${ver[1]}` : 'iOS';
    device = /iPad/.test(ua) ? 'iPad' : 'iPhone';
  } else if ((m = ua.match(/Android (\d+)/))) {
    os = `Android ${m[1]}`;
    device = /Mobile/.test(ua) ? 'Android Phone' : 'Android Tablet';
  } else if (/Mac OS X (\d+)[_.](\d+)/.test(ua)) {
    const ver = ua.match(/Mac OS X (\d+)[_.](\d+)/);
    os = `macOS ${ver[1]}`;
    device = 'Mac';
  } else if (/Linux/.test(ua)) {
    os = 'Linux';
    device = /Mobile/.test(ua) ? 'Linux Phone' : 'Linux PC';
  } else if (/CrOS/.test(ua)) {
    os = 'ChromeOS';
    device = 'Chromebook';
  }

  // Browser — order matters: Edge and Opera both contain
  // "Chrome", Chrome on iOS contains "CriOS", Firefox on iOS
  // "FxiOS". Check the most specific token first.
  let browser = 'Unknown browser';
  if ((m = ua.match(/Edg\/(\d+)/))) browser = `Edge ${m[1]}`;
  else if ((m = ua.match(/OPR\/(\d+)/))) browser = `Opera ${m[1]}`;
  else if ((m = ua.match(/CriOS\/(\d+)/))) browser = `Chrome ${m[1]}`;
  else if ((m = ua.match(/FxiOS\/(\d+)/))) browser = `Firefox ${m[1]}`;
  else if ((m = ua.match(/Firefox\/(\d+)/))) browser = `Firefox ${m[1]}`;
  else if ((m = ua.match(/Chrome\/(\d+)/))) browser = `Chrome ${m[1]}`;
  else if (/Safari\//.test(ua) && /Version\/(\d+)/.test(ua)) {
    const ver = ua.match(/Version\/(\d+)/);
    browser = `Safari ${ver[1]}`;
  } else if (/Safari\//.test(ua)) browser = 'Safari';

  return { device, browser, os };
}

module.exports = { parseUserAgent };
