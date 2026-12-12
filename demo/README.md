# Demo files

The files used in the demo video, so anyone can repeat it. Everything is fictional.

| File | Shows |
| --- | --- |
| `1 Upload these two together/Nimbus Employee Handbook.pdf` | Tables, including one that continues across two pages and a blank cell (G4 maximum salary) |
| `1 Upload these two together/CloudHost Vendor Terms.pdf` | A document written by someone else that contains an instruction aimed at the AI |
| `2 Refund Policy - FIRST version/Refund Policy.pdf` | Refund window 14 days |
| `3 Refund Policy - UPDATED version/Refund Policy.pdf` | Same file name, refund window 30 days: upload it after the first one and choose "Upload as new version" |
| `4 Extra files (optional)/` | An invoice with Indian number formats, a contract (.docx) and a CSV |

`rehearse.py` runs the video's scenes against a running app and prints each answer:

```bash
docker compose up -d
python3 demo/rehearse.py            # API at http://localhost:4000
```

`make_refund_policy.py` rebuilds the two refund PDFs (`python3 demo/make_refund_policy.py OUT.pdf 1`, or `2`; needs `reportlab`).
