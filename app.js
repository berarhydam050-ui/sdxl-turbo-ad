(function () {
  var currentImageUrl = "", currentPrompt = "", selectedStyle = "none", selectedRatio = "1:1", refImages = [];
  var pendingTier = "paid", pendingYmid = "";
  function renderRefs() {
    var thumbs = document.getElementById("ref-thumbs"), clearBtn = document.getElementById("ref-clear");
    if (!thumbs) return;
    thumbs.replaceChildren();
    refImages.forEach(function (dataUrl, i) {
      var wrap = document.createElement("div"); wrap.className = "ref-thumb";
      var img = document.createElement("img"); img.src = dataUrl; img.alt = "ref " + i;
      var rm = document.createElement("button"); rm.type = "button"; rm.className = "rm"; rm.textContent = "×";
      rm.onclick = function () { refImages.splice(i, 1); renderRefs(); };
      wrap.appendChild(img); wrap.appendChild(rm); thumbs.appendChild(wrap);
    });
    if (clearBtn) clearBtn.hidden = refImages.length === 0;
  }
  var refClear = document.getElementById("ref-clear");
  if (refClear) refClear.onclick = function () { refImages = []; renderRefs(); };
  var refInput = document.getElementById("ref-input");
  if (refInput) refInput.onchange = function (e) {
    var files = Array.prototype.slice.call(e.target.files || []); e.target.value = "";
    if (!files.length) return;
    var room = 10 - refImages.length;
    if (room <= 0) { toast("Max 10 reference images"); return; }
    files.slice(0, room).forEach(function (file) {
      if (!file.type || file.type.indexOf("image/") !== 0) return;
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = reader.result, img = new Image();
        img.onload = function () {
          var maxSide = 768, w = img.width, h = img.height;
          if (w > maxSide || h > maxSide) {
            var scale = maxSide / Math.max(w, h);
            w = Math.round(w * scale); h = Math.round(h * scale);
            var canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
            canvas.getContext("2d").drawImage(img, 0, 0, w, h);
            dataUrl = canvas.toDataURL("image/jpeg", 0.88);
          }
          if (refImages.length < 10) { refImages.push(dataUrl); renderRefs(); }
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  };
  function tgApp() { return window.Telegram && window.Telegram.WebApp; }
  function readLaunchData() {
    if (window.__sfCapture) return window.__sfCapture;
    var tg = tgApp();
    if (tg && typeof tg.initData === "string" && tg.initData.indexOf("hash=") !== -1) { window.__sfCapture = tg.initData; return tg.initData; }
    function from(source) {
      if (!source) return "";
      var raw = source.charAt(0) === "?" || source.charAt(0) === "#" ? source.slice(1) : source;
      try { var params = new URLSearchParams(raw); var data = params.get("tgWebAppData") || ""; if (data && data.indexOf("hash=") !== -1) return data; } catch (e) {}
      return "";
    }
    var found = from(location.hash) || from(location.search);
    if (found) window.__sfCapture = found;
    return found || "";
  }
  function authHeaders(initData) { return { "X-Telegram-Init-Data": initData }; }
  function toast(msg) { var el = document.getElementById("toast"); if (!el) return; el.textContent = msg; el.classList.add("show"); setTimeout(function () { el.classList.remove("show"); }, 2500); }
  function setStatus(msg, kind) { var el = document.getElementById("status"); if (!el) return; el.textContent = msg || ""; el.className = kind || ""; }
  function showCredits(n) {
    var el = document.getElementById("credits");
    if (el) el.textContent = (n !== undefined && n !== null) ? n : "—";
    // Show purchase packs when user has fewer than 5 credits (not enough for one image)
    var packs = document.getElementById("packs");
    if (packs) {
      var balance = Number(n);
      packs.hidden = !(balance >= 0 && balance < 5);
    }
  }
  function showGate(on) {
    var gate = document.getElementById("gate");
    if (gate) gate.hidden = !on;
    // Do not force-hide packs here; showCredits controls them based on balance
  }
  document.querySelectorAll("#styles .chip").forEach(function (chip) {
    chip.onclick = function () { document.querySelectorAll("#styles .chip").forEach(function (c) { c.classList.remove("on"); }); chip.classList.add("on"); selectedStyle = chip.dataset.style; };
  });
  document.querySelectorAll("#ratios .chip").forEach(function (chip) {
    chip.onclick = function () { document.querySelectorAll("#ratios .chip").forEach(function (c) { c.classList.remove("on"); }); chip.classList.add("on"); selectedRatio = chip.dataset.ratio; };
  });
  document.querySelectorAll(".tab").forEach(function (tab) {
    tab.onclick = function () {
      document.querySelectorAll(".tab").forEach(function (t) { t.classList.remove("on"); });
      document.querySelectorAll(".view").forEach(function (v) { v.classList.remove("on"); });
      tab.classList.add("on");
      var view = document.getElementById(tab.dataset.view);
      if (view) view.classList.add("on");
      if (tab.dataset.view === "gallery") loadGallery();
      if (tab.dataset.view === "costs") loadCosts();
    };
  });
  function loadCredits() {
    var initData = readLaunchData();
    if (!initData) { showCredits("—"); showGate(true); return; }
    showGate(false);
    fetch("/api/credits", { headers: authHeaders(initData) }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.balance != null) showCredits(d.balance);
      if (d && d.unlimited) {
        var t = document.getElementById("tab-costs");
        if (t) t.hidden = false;
        // Hide packs for unlimited users
        var packs = document.getElementById("packs");
        if (packs) packs.hidden = true;
      }
    }).catch(function () {});
  }
  function loadGallery() {
    var initData = readLaunchData();
    if (!initData) return;
    fetch("/api/gallery", { headers: authHeaders(initData) }).then(function (r) { return r.json(); }).then(function (d) {
      var grid = document.getElementById("grid"), empty = document.getElementById("empty");
      if (!grid) return;
      // API returns { images: [...] } — not items
      var items = (d && d.images) || [];
      grid.replaceChildren();
      if (empty) empty.style.display = items.length ? "none" : "block";
      items.forEach(function (it) {
        if (!it || !it.url || it.url.indexOf("https://") !== 0) return;
        var card = document.createElement("div"); card.className = "g-card";
        var img = document.createElement("img");
        img.alt = "";
        img.referrerPolicy = "no-referrer";
        img.src = it.url;
        var meta = document.createElement("div");
        meta.className = "g-meta";
        meta.textContent = (it.prompt || "").slice(0, 40);
        card.appendChild(img);
        card.appendChild(meta);
        grid.appendChild(card);
      });
    }).catch(function () {});
  }
  function loadCosts() {
    var initData = readLaunchData();
    if (!initData) return;
    fetch("/api/costs", { headers: authHeaders(initData) }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.owner) return;
      document.getElementById("stat-today-usd").textContent = "$" + (d.today && d.today.usd != null ? Number(d.today.usd).toFixed(4) : "0.0000");
      document.getElementById("stat-today-meta").textContent = (d.today_label ? d.today_label + " · " : "") + (d.today && d.today.images || 0) + " images · " + (d.today && d.today.cold_starts || 0) + " cold";
      document.getElementById("stat-all-usd").textContent = "$" + (d.all_time && d.all_time.usd != null ? Number(d.all_time.usd).toFixed(4) : "0.0000");
      document.getElementById("stat-all-meta").textContent = (d.all_time && d.all_time.images || 0) + " images · " + (d.all_time && d.all_time.cold_starts || 0) + " cold";
      var chart = document.getElementById("cost-chart"); chart.replaceChildren();
      var recent = (d.recent || []).filter(function (r) { return r.status === "done" && r.estimated_usd != null; }).slice(0, 30).reverse();
      if (!recent.length) {
        var emptyChart = document.createElement("div");
        emptyChart.className = "chart-empty";
        emptyChart.textContent = "Generate images to see the chart";
        chart.appendChild(emptyChart);
      }
      else {
        var max = Math.max.apply(null, recent.map(function (r) { return Number(r.estimated_usd) || 0; })) || 0.01;
        recent.forEach(function (r) {
          var h = Math.max(4, Math.round((Number(r.estimated_usd) || 0) / max * 120));
          var bar = document.createElement("div");
          bar.className = "cost-bar";
          bar.style.height = h + "px";
          bar.title = "$" + Number(r.estimated_usd).toFixed(6);
          chart.appendChild(bar);
        });
      }
      var tbody = document.getElementById("cost-tbody"); tbody.replaceChildren();
      (d.recent || []).forEach(function (r) {
        var tr = document.createElement("tr");
        var when = r.started_at ? new Date(r.started_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
        [when, r.telegram_id || "", r.duration_sec != null ? r.duration_sec : "—", r.estimated_usd != null ? "$" + Number(r.estimated_usd).toFixed(6) : "—", r.cold_start ? "COLD" : (r.status || "")].forEach(function (value, index) {
          var td = document.createElement("td");
          if (index === 3) td.className = "cost-usd";
          td.textContent = value;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      if (!(d.recent || []).length) {
        var trEmpty = document.createElement("tr");
        var tdEmpty = document.createElement("td");
        tdEmpty.colSpan = 5;
        tdEmpty.className = "cost-empty";
        tdEmpty.textContent = "No data yet";
        trEmpty.appendChild(tdEmpty);
        tbody.appendChild(trEmpty);
      }
    }).catch(function () {});
  }
  document.getElementById("btn-generate").onclick = function () {
    var initData = readLaunchData();
    if (!initData) { showGate(true); return; }
    var prompt = document.getElementById("prompt").value.trim();
    if (!prompt) { setStatus("Enter a prompt", "err"); return; }
    var tier = pendingTier === "free" ? "free" : "paid";
    var ymid = pendingYmid;
    pendingTier = "paid";
    pendingYmid = "";
    var btn = document.getElementById("btn-generate");
    btn.disabled = true;
    // reset preview while generating
    var after = document.getElementById("after-actions");
    if (after) after.hidden = true;
    var ph = document.getElementById("ph");
    var resultImg = document.getElementById("result");
    if (resultImg) { resultImg.hidden = true; resultImg.removeAttribute("src"); }
    if (ph) ph.hidden = false;
    setStatus("Submitting…");
    var body = { prompt: prompt, style: selectedStyle, ratio: selectedRatio, tier: tier };
    if (tier === "free") body.ymid = ymid;
    if (refImages.length) body.images = refImages;
    fetch("/api/generate", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)), body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok) {
          setStatus((x.d && x.d.error) || "Failed", "err");
          btn.disabled = false;
          if (x.d && x.d.balance != null) showCredits(x.d.balance);
          // Show packs on insufficient credits
          if (x.d && (x.d.error || "").indexOf("credits") !== -1) {
            var packs = document.getElementById("packs");
            if (packs) packs.hidden = false;
          }
          return;
        }
        if (x.d && x.d.balance != null) showCredits(x.d.balance);
        var jobId = x.d.job_id;
        var jobToken = x.d.job_token;
        if (!jobId || !jobToken) { setStatus("No job id returned", "err"); btn.disabled = false; return; }
        setStatus("Generating… (cold start can take 1–3 min)");
        var tries = 0;
        var finished = false;
        function poll() {
          if (finished) return;
          tries++;
          fetch("/api/result?job_id=" + encodeURIComponent(jobId), { headers: Object.assign(authHeaders(initData), { "X-Job-Token": jobToken }) })
            .then(function (r) {
              // allow up to ~6 minutes for cold L4 wake + gen
              if (r.status === 204) {
                if (tries < 180) setTimeout(poll, 2000);
                else { finished = true; setStatus("Timed out — try again", "err"); btn.disabled = false; }
                return null;
              }
              return r.json().then(function (d) {
                return { status: r.status, ok: r.ok, d: d };
              }).catch(function () {
                // Non-JSON body (rare) — keep polling while tries remain
                return { status: r.status, ok: false, d: null, parseError: true };
              });
            })
            .then(function (x) {
              if (!x || finished) return;
              if (x.parseError) {
                if (tries < 180) setTimeout(poll, 2000);
                else { finished = true; setStatus("Error reading result", "err"); btn.disabled = false; }
                return;
              }
              if (!x.ok) {
                // Real failure from server (generation failed, store failed, etc.)
                // For transient "Could not store" we can keep polling a few more times
                // because the image is still in Modal now.
                var errMsg = (x.d && x.d.error) || "Failed";
                if (errMsg.indexOf("Could not store") !== -1 && tries < 180) {
                  setTimeout(poll, 2500);
                  return;
                }
                finished = true;
                setStatus(errMsg, "err");
                btn.disabled = false;
                if (x.d && x.d.balance != null) showCredits(x.d.balance);
                return;
              }
              // Success
              finished = true;
              currentImageUrl = x.d.url;
              currentPrompt = prompt;
              if (ph) ph.hidden = true;
              if (resultImg) {
                var loadAttempts = 0;
                function tryLoad() {
                  loadAttempts++;
                  resultImg.onload = function () {
                    resultImg.hidden = false;
                    setStatus("Done", "ok");
                  };
                  resultImg.onerror = function () {
                    if (loadAttempts < 3) {
                      // Retry after a short delay (Supabase CDN sometimes needs a moment)
                      setTimeout(tryLoad, 800 * loadAttempts);
                    } else {
                      setStatus("Image URL failed to load — try Download or regenerate", "err");
                      // Keep the download button available even if preview fails
                      if (after) after.hidden = false;
                    }
                  };
                  // Cache-bust on retries
                  var url = x.d.url + (loadAttempts > 1 ? (x.d.url.indexOf("?") === -1 ? "?" : "&") + "t=" + Date.now() : "");
                  resultImg.src = url;
                  resultImg.hidden = false;
                }
                tryLoad();
              }
              if (after) after.hidden = false;
              setStatus("Done", "ok");
              btn.disabled = false;
            })
            .catch(function () {
              if (finished) return;
              if (tries < 180) setTimeout(poll, 2000);
              else { finished = true; setStatus("Network error", "err"); btn.disabled = false; }
            });
        }
        setTimeout(poll, 2000);
      }).catch(function () { setStatus("Network error", "err"); btn.disabled = false; });
  };
  document.getElementById("btn-download").onclick = function () {
    if (!currentImageUrl) return;
    var initData = readLaunchData();
    // save to gallery via POST /api/gallery (not /api/save)
    fetch("/api/gallery", {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)),
      body: JSON.stringify({ url: currentImageUrl, prompt: currentPrompt })
    }).then(function (r) { return r.json(); }).then(function () { toast("Saved to gallery"); }).catch(function () { toast("Save failed"); });
    var a = document.createElement("a"); a.href = currentImageUrl; a.download = "stillframe.png"; a.target = "_blank"; a.click();
  };
  document.querySelectorAll("[data-pack]").forEach(function (b) {
    b.onclick = function () {
      var initData = readLaunchData();
      if (!initData) return;
      fetch("/api/create-invoice", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)), body: JSON.stringify({ pack_id: b.dataset.pack }) })
        .then(function (r) { return r.json(); }).then(function (d) {
          var tg = window.Telegram && window.Telegram.WebApp;
          if (!(d && d.invoice_url && tg && tg.openInvoice)) { toast((d && d.error) || "Could not start payment"); return; }
          tg.openInvoice(d.invoice_url, function (status) {
            if (status !== "paid") { if (status && status !== "cancelled") toast("Payment not completed"); return; }
            fetch("/api/confirm-payment", {
              method: "POST",
              headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)),
              body: JSON.stringify({ pack_id: d.pack_id, payload: d.payload, status: "paid" })
            }).then(function (r) { return r.json(); }).then(function (paid) {
              if (paid && paid.balance != null) showCredits(paid.balance);
              else loadCredits();
              if (paid && paid.error) toast(paid.error);
              else toast(paid && paid.already ? "Payment already added" : "Credits added");
            }).catch(function () { toast("Payment received. Refresh credits in a moment."); });
          });
        }).catch(function () { toast("Payment error"); });
    };
  });
  var AD_PLACEMENT = "use-bot";
  var PENDING_KEY = "sf_pending_ad";
  var confirmBusy = false;
  var preloadedYmid = "";
  function newYmid() {
    var ymid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ("ym" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
    return String(ymid).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  }
  function showAd() { return typeof window.show_12397152 === "function" ? window.show_12397152 : null; }
  function ensureTelegram() {
    var tg = tgApp();
    if (!tg) return null;
    try { tg.ready(); tg.expand(); } catch (e) {}
    return tg;
  }
  function preloadAd(ymid) {
    var show = showAd();
    if (!show || !ymid) return;
    preloadedYmid = ymid;
    try {
      var pending = show({ type: "preload", ymid: ymid, requestVar: AD_PLACEMENT });
      if (pending && typeof pending.catch === "function") pending.catch(function () {});
    } catch (e) {}
  }
  function savePending(ymid, prompt) {
    try {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({
        ymid: ymid, prompt: prompt, style: selectedStyle, ratio: selectedRatio, ts: Date.now()
      }));
    } catch (e) {}
  }
  function clearPending() {
    try { sessionStorage.removeItem(PENDING_KEY); } catch (e) {}
  }
  function readPending() {
    try {
      var raw = sessionStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || !data.ymid || Date.now() - Number(data.ts || 0) > 10 * 60 * 1000) { clearPending(); return null; }
      return data;
    } catch (e) { return null; }
  }
  function pollReward(ymid, initData) {
    var tries = 0;
    return new Promise(function (resolve) {
      function tick() {
        tries++;
        fetch("/api/ad-status?ymid=" + encodeURIComponent(ymid), { headers: authHeaders(initData) })
          .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (x) {
            var status = x.ok && x.d && x.d.status;
            if (status === "valued" || status === "non_valued" || status === "used") { resolve(status); return; }
            if (tries >= 12) { resolve("missing"); return; }
            setTimeout(tick, 1000);
          })
          .catch(function () {
            if (tries >= 12) resolve("missing");
            else setTimeout(tick, 1000);
          });
      }
      tick();
    });
  }
  function finishReward(ymid, initData, sdkValued) {
    if (confirmBusy) return;
    confirmBusy = true;
    document.title = "Stillframe";
    var freeBtn = document.getElementById("btn-free");
    if (freeBtn) freeBtn.disabled = true;
    setStatus("Confirming the ad…");
    pollReward(ymid, initData).then(function (status) {
      if (status === "valued") {
        var pending = readPending();
        if (pending && pending.prompt) {
          var box = document.getElementById("prompt");
          if (box && !box.value.trim()) box.value = pending.prompt;
          if (pending.style) selectedStyle = pending.style;
          if (pending.ratio) selectedRatio = pending.ratio;
        }
        pendingTier = "free";
        pendingYmid = ymid;
        clearPending();
        confirmBusy = false;
        if (freeBtn) freeBtn.disabled = false;
        document.getElementById("btn-generate").click();
        return;
      }
      confirmBusy = false;
      if (freeBtn) freeBtn.disabled = false;
      pendingTier = "paid";
      pendingYmid = "";
      if (status === "used") {
        clearPending();
        setStatus("That ad was already used.", "err");
        return;
      }
      if (status === "non_valued" || !sdkValued) {
        clearPending();
        setStatus("That was an offer page, not a completed ad. Close it with X. Do not sign up.", "err");
        toast("Close the signup page. It does not unlock the bot.");
        preloadAd(newYmid());
        return;
      }
      clearPending();
      document.title = "Stillframe";
      setStatus("Monetag did not pay for that view, so the bot stays locked.", "err");
      preloadAd(newYmid());
    });
  }
  var freeBtn = document.getElementById("btn-free");
  if (freeBtn) freeBtn.onclick = function () {
    var initData = readLaunchData();
    if (!initData) { showGate(true); return; }
    var prompt = document.getElementById("prompt").value.trim();
    if (!prompt) { setStatus("Enter a prompt", "err"); return; }
    ensureTelegram();
    document.title = "Stillframe";
    if (window.__adSdkError) {
      toast("Ad script was blocked. Close the app and open it again.");
      return;
    }
    var show = showAd();
    if (!show) {
      toast(window.__adSdkLoaded ? "Ad zone did not start. Use the main Monetag zone." : "Ad is still loading. Wait a second and tap again.");
      return;
    }
    var ymid = preloadedYmid || newYmid();
    preloadedYmid = "";
    savePending(ymid, prompt);
    freeBtn.disabled = true;
    setStatus("Opening the ad…");
    var settled = false;
    function done(result) {
      if (settled) return;
      settled = true;
      document.title = "Stillframe";
      var valued = !!(result && result.reward_event_type === "valued");
      finishReward(ymid, initData, valued);
    }
    setTimeout(function () {
      if (settled) return;
      freeBtn.disabled = false;
      document.title = "Stillframe";
    }, 12000);
    try {
      // In-app rewarded interstitial. "pop" would open the advertiser site with no ad.
      var shown = show({ type: "end", ymid: ymid, requestVar: AD_PLACEMENT });
      if (!shown || typeof shown.then !== "function") {
        done(null);
        return;
      }
      shown.then(done).catch(function () { done(null); });
    } catch (e) {
      done(null);
    }
  };
  function boot() {
    document.title = "Stillframe";
    ensureTelegram();
    loadCredits();
    var timer = setInterval(function () {
      if (ensureTelegram() && readLaunchData()) { clearInterval(timer); loadCredits(); }
    }, 400);
    setTimeout(function () { clearInterval(timer); if (!readLaunchData()) showGate(true); }, 2500);
    setTimeout(function () {
      var started = Date.now();
      var preloadTimer = setInterval(function () {
        ensureTelegram();
        if (showAd()) { clearInterval(preloadTimer); preloadAd(newYmid()); }
        else if (Date.now() - started > 8000) clearInterval(preloadTimer);
      }, 400);
    }, 2500);
    setTimeout(function () {
      var pending = readPending();
      var initData = readLaunchData();
      if (!pending || !initData) return;
      var age = Date.now() - Number(pending.ts || 0);
      if (age > 90000) {
        fetch("/api/ad-status?ymid=" + encodeURIComponent(pending.ymid), { headers: authHeaders(initData) })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.status === "valued") finishReward(pending.ymid, initData, true);
            else clearPending();
          })
          .catch(function () { clearPending(); });
        return;
      }
      finishReward(pending.ymid, initData, true);
    }, 400);
  }
  boot();
})();
