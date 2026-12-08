export function canonicalHostname(incoming:string|null, host:string, canonicalHost:string) {
  return incoming?.split(':')[0].toLowerCase()===canonicalHost && host.toLowerCase()===canonicalHost;
}
export function siteMetadata(host:string,slug:string|undefined,page:{slug:string;canonicalHost:string;pageTitle:string;pageDescription:string},incoming:string|null) {
  const index=canonicalHostname(incoming,host,page.canonicalHost) && slug!=='home';
  return {title:page.pageTitle,description:page.pageDescription,robots:{index,follow:index},
    alternates:{canonical:'https://'+page.canonicalHost+'/'+(page.slug==='home'?'':encodeURIComponent(page.slug))}};
}
export function robotsResponse(host:string,canonical:boolean) {
  return new Response(canonical ? 'User-agent: *\nAllow: /\nDisallow: /site/\nSitemap: https://'+host+'/sitemap.xml\n' : 'User-agent: *\nDisallow: /\n',
    {headers:{'content-type':'text/plain; charset=utf-8'}});
}
export function sitemapResponse(host:string,pages:{slug:string}[],canonical:boolean) {
  if (!canonical) return new Response(null,{status:404});
  const urls=pages.map(({slug})=>'<url><loc>https://'+host+'/'+(slug==='home'?'':encodeURIComponent(slug))+'</loc></url>');
  return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+urls.join('')+'</urlset>',
    {headers:{'content-type':'application/xml; charset=utf-8'}});
}
