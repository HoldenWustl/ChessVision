"""Emit the full legal Maia-3 policy. Ordinary UCI score cp is not a move prior."""
import hashlib
import os
from pathlib import Path
import sys

MODEL = "maia3-5m"
FILE = Path(__file__).resolve().parent / "engine" / (MODEL + ".pt")
DIGEST = "ba14208b2992d85502f5fb501934abf6aaaeb355e9f3fdf90e326911f562524f"

def verify(path):
    if hashlib.sha256(path.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Unexpected Maia-3 checkpoint. Check release before replacing.")

if __name__ == "__main__" and "--download" in sys.argv:
    import urllib.request
    import shutil
    FILE.parent.mkdir(exist_ok=True)
    if not FILE.exists():
        temp = FILE.with_suffix(".part")
        with urllib.request.urlopen("https://huggingface.co/UofTCSSLab/Maia3-5M/resolve/main/maia3-5m.pt", timeout=180) as source, temp.open("wb") as dest:
            shutil.copyfileobj(source, dest)
        verify(temp)
        temp.replace(FILE)
    verify(FILE)
    print("Maia-3 5M checkpoint verified")
    sys.exit(0)

import torch
from maia3.uci import Maia3UCIEngine, parse_args
from maia3.dataset import get_legal_moves_mask

class PolicyEngine(Maia3UCIEngine):
    @torch.inference_mode()
    def cmd_go(self, line):
        self.ensure_model_loaded()
        swaps = line == "go replies"
        a,b = self.self_elo,self.oppo_elo
        if swaps:
            a,b = b,a
        tokens = self._tokens_from_history(self.history).unsqueeze(0)
        logits, _, _ = self.model(tokens,torch.tensor([a]),torch.tensor([b]))
        mask = get_legal_moves_mask(self.board,self.all_moves_dict).bool()
        scores = logits[0].float().masked_fill(~mask,float('-inf'))
        probs = torch.softmax(scores,dim=-1)
        policy = {}
        for idx in torch.where(mask)[0].tolist():
            move = self._move_from_index(idx)
            if move is not None:
                policy[move.uci()] = probs[idx].item()
        if not policy:
            self.print_bestmove(None)
            return
        import json
        print("info string maia-policy " + json.dumps(policy,allow_nan=False),flush=True)
        print("bestmove " + max(policy,key=policy.get),flush=True)

if __name__ == "__main__":
    verify(FILE)
    torch.set_num_threads(min(4,os.cpu_count() or 1))
    cfg=parse_args(["--model",MODEL,"--checkpoint-path",str(FILE),"--device","cpu","--use-uci-history"])
    PolicyEngine(cfg).run()
