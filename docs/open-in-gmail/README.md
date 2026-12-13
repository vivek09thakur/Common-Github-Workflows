# Open in Gmail

One small page that takes a link to a Gmail conversation and tries to open it in the Gmail app on a phone. On a computer it goes straight to Gmail in the browser.

## Link format

```
https://vivek09thakur.github.io/Expo_APK_Export_Workflow/open-in-gmail/#a=<gmail address>&t=<thread id>
```

- `a` is the address of the account that holds the mail.
- `t` is the thread id, in lowercase hex.
- Add `&lab=1` to get test buttons and no automatic opening.

Everything is after the `#`, so it stays in the browser and is not sent to the site that hosts the page. The page loads nothing else and keeps nothing.

## Test page

Open the page with `#lab=1`, paste a Gmail link, and tap each numbered button. The one that opens the right mail in the app is the one to set in `AUTO` at the top of the script in `index.html`.

## Good to know

- Gmail has no official link that opens one mail in the app. The links tried here are unofficial and can stop working after an app update. The page then falls back to the browser.
- The page only ever goes to `mail.google.com` or to the Gmail app. It does not accept a full link to go to.
This page is not part of the APK workflow. It only shares this repo's GitHub Pages site.
