// Setup page configuration.
//
// Edit these four values, then publish this folder. Nothing else on this page
// needs to change. Keep the file next to index.html — the page loads it with a
// plain <script src="config.js"> so it also works when opened from disk.

window.SITE_CONFIG = {
  // The name shown in the header, the page title and the footer.
  productName: 'Your Chat',

  // The public repository that holds this kit, as "user/repo". Cloudflare
  // copies it into each buyer's own GitHub account when they press Deploy.
  // The button stays disabled until this is set.
  deployRepo: '',

  // Where you host your copy of the Windows portable deployer. Leave empty to
  // hide the button. The asset name carries the version, so this points at one
  // exact release asset (a versioned name cannot use /latest/download/).
  portableUrl: '',

  // An address people can use to reach you about this node. Leave empty to
  // hide it.
  contactEmail: ''
};
