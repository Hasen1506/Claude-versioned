/** A page of the app for somebody to open: whole when the server was told its address (`SCP_PUBLIC_URL`), else the part after
 *  the site, which the page that asked completes with its own address: behind a proxy the server can't know it. */
export const appLink = (page: string): string => {
  const at = (process.env.SCP_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  return at ? `${at}/${page}` : page;
};
