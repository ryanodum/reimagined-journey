export type RequestBucket = 'all' | 'open' | 'handled';

export function requestBucket(value: string | string[] | undefined): RequestBucket {
  return value === 'open' || value === 'handled' ? value : 'all';
}

export function requestHref(bucket: RequestBucket, id?: string) {
  const path = id ? '/requests/' + encodeURIComponent(id) : '/requests';
  return bucket === 'all' ? path : path + '?bucket=' + bucket;
}
