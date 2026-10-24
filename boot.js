window.__sfCapture = (function () {
      function from(source) {
        if (!source) return "";
        var raw = source.charAt(0) === "?" || source.charAt(0) === "#" ? source.slice(1) : source;
        try {
          var params = new URLSearchParams(raw);
          var data = params.get("tgWebAppData") || "";
          if (data && data.indexOf("hash=") !== -1) return data;
        } catch (e) {}
        return "";
      }
      return from(location.hash) || from(location.search) || "";
    })();
