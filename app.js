(function () {
  var selectedMode = "fast";
  var currentImageUrl = "", currentPrompt = "", selectedStyle = "none", selectedRatio = "1:1", refImages = [];
  var ledger = [];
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
    var text = (n !== undefined && n !== null) ? String(n) : "—";
    var el = document.getElementById("credits");
    if (el) el.textContent = text;
    var sheet = document.getElementById("sheet-credits");
    if (sheet) sheet.textContent = text;
  }
  function renderLedger() {
    var list = document.getElementById("ledger");
    if (!list) return;
    list.replaceChildren();
    if (!ledger.length) {
      var empty = document.createElement("li");
      empty.className = "ledger-empty";
      empty.textContent = "No charges yet";
      list.appendChild(empty);
      return;
    }
    ledger.slice(0, 12).forEach(function (row) {
      var li = document.createElement("li");
      var label = document.createElement("span");
      label.textContent = row.label;
      var amt = document.createElement("strong");
      amt.textContent = row.amount;
      if (row.kind === "credit") amt.className = "credit";
      li.appendChild(label);
      li.appendChild(amt);
      list.appendChild(li);
    });
  }
  function pushLedger(label, amount, kind) {
    ledger.unshift({ label: label, amount: amount, kind: kind || "spend" });
    renderLedger();
  }
  function openWallet() {
    var sheet = document.getElementById("wallet-sheet");
    var backdrop = document.getElementById("sheet-backdrop");
    if (sheet) sheet.hidden = false;
    if (backdrop) backdrop.hidden = false;
    document.body.style.overflow = "hidden";
    requestAnimationFrame(function () {
      if (sheet) sheet.classList.add("open");
      if (backdrop) backdrop.classList.add("open");
    });
  }
  function closeWallet() {
    var sheet = document.getElementById("wallet-sheet");
    var backdrop = document.getElementById("sheet-backdrop");
    if (sheet) sheet.classList.remove("open");
    if (backdrop) backdrop.classList.remove("open");
    document.body.style.overflow = "";
    setTimeout(function () {
      if (sheet && !sheet.classList.contains("open")) sheet.hidden = true;
      if (backdrop && !backdrop.classList.contains("open")) backdrop.hidden = true;
    }, 280);
  }
  function showGate(on) {
    var gate = document.getElementById("gate");
    if (gate) gate.hidden = !on;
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
      if (tab.dataset.view === "made") loadMade();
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
        var madeTab = document.getElementById("tab-made");
        if (madeTab) madeTab.hidden = false;
      }
    }).catch(function () {});
  }
  function loadGallery() {
    var initData = readLaunchData();
    if (!initData) return;
    fetch("/api/gallery", { headers: authHeaders(initData) }).then(function (r) { return r.json(); }).then(function (d) {
      var grid = document.getElementById("grid"), empty = document.getElementById("empty");
      if (!grid) return;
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
  function downloadMade(url) {
    var tg = window.Telegram && window.Telegram.WebApp;
    if (tg && typeof tg.downloadFile === "function") {
      tg.downloadFile({ url: url, file_name: "stillframe.png" }, function () {});
      return;
    }
    var a = document.createElement("a");
    a.href = url;
    a.download = "stillframe.png";
    a.target = "_blank";
    a.rel = "noopener";
    a.click();
  }
  function loadMade() {
    var initData = readLaunchData();
    var list = document.getElementById("made-list");
    if (!initData || !list) return;
    fetch("/api/costs", { headers: authHeaders(initData) }).then(function (r) { return r.json(); }).then(function (d) {
      list.replaceChildren();
      if (!d) return;
      var items = d.items || [];
      if (!items.length) {
        var none = document.createElement("p");
        none.className = "made-empty";
        none.textContent = d.ready === false
          ? "Run the database update, then open this tab again."
          : "Nobody has made a picture yet.";
        list.appendChild(none);
        return;
      }
      if (d.ready === false) {
        var need = document.createElement("p");
        need.className = "made-empty";
        need.textContent = "Pictures are here. Prompts appear after the database update.";
        list.appendChild(need);
      }
      items.forEach(function (item) {
        var card = document.createElement("article");
        card.className = "glass-card made-card";
        if (item.image_url) {
          var pic = document.createElement("img");
          pic.alt = item.prompt || "Generated picture";
          pic.src = item.image_url;
          card.appendChild(pic);
        }
        var prompt = document.createElement("p");
        prompt.className = "made-prompt";
        prompt.textContent = item.prompt || "(prompt was not stored for this older picture)";
        var meta = document.createElement("span");
        meta.className = "made-meta";
        var when = item.started_at ? new Date(item.started_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
        var money = item.estimated_usd != null ? "$" + Number(item.estimated_usd).toFixed(4) : "";
        var seconds = item.duration_sec != null ? item.duration_sec + "s" : "";
        meta.textContent = [
          item.mode === "hq" ? "HQ" : (item.mode ? "Fast" : ""),
          item.style || "",
          item.ratio || "",
          item.status || "",
          item.cold_start ? "cold start" : "",
          seconds,
          money,
          item.telegram_id ? "user " + item.telegram_id : "",
          when
        ].filter(Boolean).join(" · ");
        var actions = document.createElement("div");
        actions.className = "made-actions";
        if (item.image_url) {
          var save = document.createElement("button");
          save.type = "button";
          save.className = "btn primary";
          save.textContent = "Download";
          save.onclick = function () { downloadMade(item.image_url); };
          actions.appendChild(save);
        }
        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn quiet";
        remove.textContent = "Delete";
        remove.onclick = function () {
          if (!window.confirm("Delete this picture?")) return;
          remove.disabled = true;
          fetch("/api/costs", {
            method: "DELETE",
            headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)),
            body: JSON.stringify({ job_id: item.job_id })
          }).then(function (r) { return r.json(); }).then(function (out) {
            if (out && out.ok) card.remove();
            else remove.disabled = false;
          }).catch(function () { remove.disabled = false; });
        };
        actions.appendChild(remove);
        card.appendChild(prompt);
        card.appendChild(meta);
        card.appendChild(actions);
        list.appendChild(card);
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
      } else {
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

  function syncGenerateLabel() {
    var btn = document.getElementById("btn-generate");
    if (!btn) return;
    if (selectedMode === "hq") btn.textContent = "Generate · HQ · 4 ★";
    else btn.textContent = "Generate · Fast · 2 ★";
  }
  var modes = document.getElementById("modes");
  if (modes) {
    modes.addEventListener("click", function (e) {
      var b = e.target.closest("[data-mode]");
      if (!b) return;
      selectedMode = b.getAttribute("data-mode") === "hq" ? "hq" : "fast";
      modes.querySelectorAll("[data-mode]").forEach(function (x) {
        x.classList.toggle("on", x === b);
      });
      syncGenerateLabel();
    });
  }
  syncGenerateLabel();

  var AD_PLACEMENT = "generate";
  var preloadedYmid = "";
  function newYmid() {
    var ymid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : ("ym" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
    return String(ymid).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  }
  function showAdFn() { return typeof window.show_12397152 === "function" ? window.show_12397152 : null; }
  function startInApp() {
    var show = showAdFn();
    if (!show || window.__sfInAppOn) return;
    window.__sfInAppOn = true;
    try {
      var pending = show({
        type: "inApp",
        inAppSettings: { frequency: 8, capping: 12, interval: 20, timeout: 1, everyPage: false }
      });
      if (pending && typeof pending.catch === "function") pending.catch(function () {});
    } catch (e) { window.__sfInAppOn = false; }
  }
  function loadSdkDirect() {
    if (showAdFn() || document.querySelector("script[data-sdk-fallback]")) return;
    var tag = document.createElement("script");
    tag.src = "https://libtl.com/sdk.js";
    tag.async = false;
    tag.dataset.zone = "12397152";
    tag.dataset.sdk = "show_12397152";
    tag.dataset.auto = "8/12/20/1/0";
    tag.dataset.sdkFallback = "1";
    tag.referrerPolicy = "origin";
    tag.onload = function () { startInApp(); };
    document.head.appendChild(tag);
  }
  function beginGenerate(initData, prompt) {
    var tier = "paid";
    var btn = document.getElementById("btn-generate");
    btn.disabled = true;
    var after = document.getElementById("after-actions");
    if (after) after.hidden = true;
    var ph = document.getElementById("ph");
    var resultImg = document.getElementById("result");
    if (resultImg) { resultImg.hidden = true; resultImg.removeAttribute("src"); }
    if (ph) ph.hidden = false;
    setStatus("Submitting…");
    var progress = document.getElementById("progress");
    if (progress) progress.hidden = false;
    var body = { prompt: prompt, style: selectedStyle, ratio: selectedRatio, tier: "paid", mode: selectedMode };
    if (refImages.length) body.images = refImages;
    fetch("/api/generate", { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, authHeaders(initData)), body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok) {
          setStatus((x.d && x.d.error) || "Failed", "err");
          btn.disabled = false;
          if (typeof progress !== "undefined" && progress) progress.hidden = true;
          if (x.d && x.d.balance != null) showCredits(x.d.balance);
          var err = (x.d && x.d.error) || "";
          if (err.indexOf("Stars") !== -1 || err.indexOf("credits") !== -1) openWallet();
          return;
        }
        if (x.d && x.d.balance != null) showCredits(x.d.balance);
        pushLedger(selectedMode === "hq" ? "HQ · 50-step" : "Fast · 4-step", selectedMode === "hq" ? "−4" : "−2", "spend");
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
              if (r.status === 204) {
                if (tries < 180) setTimeout(poll, 2000);
                else { finished = true; setStatus("Timed out — try again", "err"); btn.disabled = false; }
                return null;
              }
              return r.json().then(function (d) {
                return { status: r.status, ok: r.ok, d: d };
              }).catch(function () {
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
                    if (loadAttempts < 3) setTimeout(tryLoad, 800 * loadAttempts);
                    else {
                      setStatus("Image URL failed to load — try Download or regenerate", "err");
                      if (after) after.hidden = false;
                    }
                  };
                  var url = x.d.url + (loadAttempts > 1 ? (x.d.url.indexOf("?") === -1 ? "?" : "&") + "t=" + Date.now() : "");
                  resultImg.src = url;
                  resultImg.hidden = false;
                }
                tryLoad();
              }
              if (after) after.hidden = false;
              setStatus("Done", "ok");
              if (progress) progress.hidden = true;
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
  }

  document.getElementById("btn-generate").onclick = function () {
    var initData = readLaunchData();
    if (!initData) { showGate(true); return; }
    var prompt = document.getElementById("prompt").value.trim();
    if (!prompt) { setStatus("Enter a prompt", "err"); return; }
    var btn = document.getElementById("btn-generate");
    if (btn.disabled) return;
    ensureTelegram();
    var show = showAdFn();
    if (!show) {
      setStatus("Ad is still loading. Wait 2 seconds and tap Generate again.", "err");
      toast("The ad has to load before an image can start");
      return;
    }
    btn.disabled = true;
    setStatus("Open the rewarded ad to generate");
    var ymid = newYmid();
    var started = false;
    function deny(msg) {
      if (started) return;
      started = true;
      btn.disabled = false;
      setStatus(msg, "err");
      toast(msg);
    }
    function allow(result) {
      if (started) return;
      var kind = result && result.reward_event_type;
      if (kind === "non_valued") {
        deny("The ad was not counted. Tap Generate and open it.");
        return;
      }
      started = true;
      beginGenerate(initData, prompt);
    }
    var timer = setTimeout(function () { deny("The ad did not open. Tap Generate again."); }, 20000);
    try {
      var shown = show({ type: "pop", ymid: ymid, requestVar: AD_PLACEMENT });
      if (!shown || typeof shown.then !== "function") { clearTimeout(timer); deny("Rewarded popup is not available."); return; }
      shown.then(function (result) { clearTimeout(timer); allow(result); }, function () { clearTimeout(timer); deny("Open the ad to generate."); });
    } catch (e) {
      clearTimeout(timer);
      deny("Open the ad to generate.");
    }
  };
  document.getElementById("btn-download").onclick = function () {
    if (!currentImageUrl) return;
    var initData = readLaunchData();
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
              else {
                if (!(paid && paid.already)) {
                  var added = b.dataset.pack === "pack_400" ? 400 : b.dataset.pack === "pack_150" ? 150 : b.dataset.pack === "sub_month" ? 800 : 50;
                  pushLedger("Stars pack", "+" + added, "credit");
                }
                toast(paid && paid.already ? "Payment already added" : "Stars added");
              }
            }).catch(function () { toast("Payment received. Refresh credits in a moment."); });
          });
        }).catch(function () { toast("Payment error"); });
    };
  });

  var topupBtn = document.getElementById("btn-topup");
  if (topupBtn) topupBtn.onclick = openWallet;
  var backdrop = document.getElementById("sheet-backdrop");
  if (backdrop) backdrop.onclick = closeWallet;
  var sheetClose = document.getElementById("sheet-close");
  if (sheetClose) sheetClose.onclick = closeWallet;
  renderLedger();

  function ensureTelegram() {
    var tg = tgApp();
    if (!tg) return null;
    try { tg.ready(); tg.expand(); } catch (e) {}
    return tg;
  }

  function boot() {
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
        if (showAdFn()) { clearInterval(preloadTimer); startInApp(); }
        else if (Date.now() - started > 4000) {
          clearInterval(preloadTimer);
          loadSdkDirect();
        }
      }, 300);
    }, 200);
  }
  boot();
})();
