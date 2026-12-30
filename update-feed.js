// Where installed tills look for new versions: the public repository that holds only installers
// (package.json build.publish, written into the installed app as app-update.yml). No login, no token.

/**
 * True when that place holds no finished release yet (or can't be found), as opposed to a real failure. The answer of
 * a check made while nothing is known to be available: a missing file of an announced version is a real failure.
 */
export function nothingPublished(err) {
  const code = err?.code;
  return code === 'HTTP_ERROR_404' || code === 'ERR_XML_MISSED_ELEMENT' || code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS';
}
