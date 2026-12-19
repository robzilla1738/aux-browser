// Runs in Safari when the page is shared to Aux, so Aux gets the page as the user sees it,
// signed-in content included.
var AuxSharePage = function () {};

AuxSharePage.prototype = {
  run: function (args) {
    // As much as a Mac chat takes in one message; the chat trims it to its model.
    var MAX_CHARS = 400000;
    var clean = function (s) { return String(s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(); };
    var selection = '';
    try { selection = clean(String(window.getSelection())).slice(0, MAX_CHARS); } catch (e) {}
    var root = document.body;
    var postID = /(^|\.)(x|twitter)\.com$/i.test(location.hostname)
      ? /^\/(?:[^/]+\/status|i\/(?:web\/)?status)\/(\d+)/.exec(location.pathname) : null;
    if (postID) {
      var isQuote = function (el, article) {
        for (var cur = el; cur && cur !== article; cur = cur.parentElement) {
          var tid = cur.getAttribute && cur.getAttribute('data-testid');
          if (tid === 'quoteTweet') return true;
          if (cur.tagName !== 'A' && cur.getAttribute && cur.getAttribute('role') === 'link'
            && cur.querySelector('[data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="User-Name"], time')) {
            return true;
          }
        }
        return false;
      };
      var statusID = function (anchor) {
        try {
          var match = /\/status\/(\d+)(?:\/|$)/.exec(new URL(anchor.href, location.href).pathname);
          return match ? match[1] : null;
        } catch (e) {
          return null;
        }
      };
      root = Array.from(document.querySelectorAll('article')).find(function (article) {
        var anchors = [];
        article.querySelectorAll('time').forEach(function (timeEl) {
          var anchor = timeEl.closest('a[href]');
          if (anchor && !isQuote(anchor, article)) anchors.push(anchor);
        });
        article.querySelectorAll('a.text-secondary.inline-flex[href*="/status/"]').forEach(function (anchor) {
          if (!isQuote(anchor, article)) anchors.push(anchor);
        });
        return anchors.some(function (anchor) { return statusID(anchor) === postID[1]; });
      });
      if (!root) {
        args.completionFunction({ url: location.href, title: document.title || '', text: '', selection: selection });
        return;
      }
      var parts = [];
      var articleBody = Array.from(root.querySelectorAll('[data-testid="twitterArticleRichTextView"]')).find(function (el) {
        return !isQuote(el, root);
      }) || Array.from(root.querySelectorAll('[data-testid="twitterArticleReadView"]')).find(function (el) {
        return !isQuote(el, root);
      });
      var articleTitle = Array.from(root.querySelectorAll('[data-testid="twitter-article-title"]')).find(function (el) {
        return !isQuote(el, root);
      });
      if (articleTitle && (!articleBody || !articleBody.contains(articleTitle))) {
        var titleText = clean(articleTitle.innerText || articleTitle.textContent);
        if (titleText) parts.push(titleText);
      }
      if (articleBody) {
        var articleText = clean(articleBody.innerText || articleBody.textContent);
        if (articleText) parts.push(articleText);
      } else {
        var focalBody = Array.from(root.querySelectorAll('[data-testid="tweetText"], .whitespace-pre-wrap')).find(function (el) {
          return !isQuote(el, root);
        });
        if (focalBody) {
          var focalText = clean(focalBody.innerText || focalBody.textContent);
          if (focalText) parts.push(focalText);
        }
      }
      var focalImages = Array.from(root.querySelectorAll('img[src*="pbs.twimg.com/media/"]')).filter(function (img) {
        return !isQuote(img, root);
      });
      var describedImage = false;
      focalImages.forEach(function (image) {
        var alt = clean(image.getAttribute('alt'));
        if (alt && alt !== 'Image') {
          parts.push('[Image: ' + alt + ']');
          describedImage = true;
        }
      });
      var hasFocalPhoto = focalImages.length > 0 || Array.from(root.querySelectorAll('[data-testid="tweetPhoto"]')).some(function (el) {
        return !isQuote(el, root);
      });
      if (!describedImage && hasFocalPhoto && parts.length === 0) {
        parts.push('[Image attached.]');
      }
      if (Array.from(root.querySelectorAll('video')).some(function (video) { return !isQuote(video, root); })) {
        parts.push('[Video attached. Video and audio have not been transcribed.]');
      }
      var quotedBody = Array.from(root.querySelectorAll('[data-testid="tweetText"], .whitespace-pre-wrap')).find(function (el) {
        return isQuote(el, root);
      });
      if (quotedBody) {
        var quotedText = clean(quotedBody.innerText || quotedBody.textContent);
        if (quotedText) parts.push('[Quoted post: ' + quotedText + ']');
      }
      var postText = parts.join('\n');
      args.completionFunction({ url: location.href, title: document.title || '', text: postText.slice(0, MAX_CHARS), selection: selection });
      return;
    }
    try {
      var best = null, bestLength = 0;
      document.querySelectorAll('article, main, [role="main"]').forEach(function (el) {
        var length = (el.innerText || '').length;
        if (length > bestLength) { best = el; bestLength = length; }
      });
      if (best && bestLength > 400) root = best;
    } catch (e) {}
    var text = '';
    try { text = clean(root ? root.innerText : '').slice(0, MAX_CHARS); } catch (e) {}
    args.completionFunction({ url: location.href, title: document.title || '', text: text, selection: selection });
  },
  finalize: function () {}
};

var ExtensionPreprocessingJS = new AuxSharePage();
