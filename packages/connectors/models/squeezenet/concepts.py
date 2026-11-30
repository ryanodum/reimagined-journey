"""Export WordNet 3.0 synonyms and bounded hypernyms for the model’s 1,000 output classes."""
import json, sys
from collections import deque
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile

def main():
    root=Path(__file__).parent
    corpus=Path(sys.argv[1])
    if sha256(corpus.read_bytes()).hexdigest()!="cbda5ea6eef7f36a97a43d4a75f85e07fccbb4f23657d27b4ccbc93e2646ab59":
        raise SystemExit("Expected the original WordNet 3.0 corpus")
    with ZipFile(corpus) as archive:
        (root/"WORDNET-LICENSE.txt").write_bytes(archive.read("wordnet/LICENSE"))
        nouns={}
        for line in archive.read("wordnet/data.noun").decode("ascii").splitlines():
            if not line[:1].isdigit():continue
            vals=line.partition("|")[0].split()
            count=int(vals[3],16)
            words=[vals[4+2*i].replace("_"," ").lower() for i in range(count)]
            pos=4+count*2
            edges=[vals[pos+2+i*4] for i in range(int(vals[pos])) if vals[pos+1+i*4] in ("@","@i") and vals[pos+3+i*4]=="n"]
            nouns[vals[0]]=(words,edges)
    result=[]
    for entry in (root/"labels.txt").read_text().splitlines():
        initial=entry.split(" ",1)[0][1:]
        levels=[set() for _ in range(5)]
        q=deque([(initial,0)])
        seen=set()
        while q:
            key,depth=q.popleft()
            if key in seen:continue
            seen.add(key)
            terms,parents=nouns[key]
            levels[depth].update(terms)
            if depth+1<len(levels):q.extend((p,depth+1) for p in parents)
        result.append([sorted(level) for level in levels])
    assert len(result)==1000
    (root/"concepts.json").write_text(json.dumps(result,ensure_ascii=True,separators=(",",":"))+"\n")

if __name__=="__main__":main()
