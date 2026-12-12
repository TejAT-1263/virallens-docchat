import sys
from reportlab.lib.pagesizes import A4
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle
out, ver = sys.argv[1], sys.argv[2]
v1 = ver == '1'
st = getSampleStyleSheet()
doc = SimpleDocTemplate(out, pagesize=A4, title='Refund Policy', author='Nimbus Analytics')
win = '14 days' if v1 else '30 days'
eff = '1 March 2026' if v1 else '1 June 2026'
rows = [['Plan', 'Refund window', 'Refund method', 'Processing time'],
        ['Monthly', win, 'Original card', '5 business days' if v1 else '3 business days'],
        ['Annual', win, 'Original card', '7 business days' if v1 else '5 business days'],
        ['Enterprise', 'As per contract', 'Bank transfer', '10 business days']]
t = Table(rows, colWidths=[90, 100, 110, 120])
t.setStyle(TableStyle([('GRID', (0, 0), (-1, -1), 0.5, colors.grey), ('BACKGROUND', (0, 0), (-1, 0), colors.HexColor('#e8eef7')),
                       ('FONTNAME', (0, 0), (-1, 0), 'Helvetica-Bold'), ('FONTSIZE', (0, 0), (-1, -1), 10)]))
story = [Paragraph('Nimbus Analytics - Customer Refund Policy', st['Title']),
         Paragraph(f'Version {ver}. Effective {eff}.', st['Normal']), Spacer(1, 10),
         Paragraph('1. Eligibility', st['Heading2']),
         Paragraph(f'Customers can request a refund within {win} of purchase. Refunds are not available for usage-based '
                   'charges (API calls and storage overage) once they have been billed.', st['Normal']),
         Paragraph('2. Refund windows and timelines', st['Heading2']), t, Spacer(1, 10),
         Paragraph('3. How to request a refund', st['Heading2']),
         Paragraph('Email billing@nimbus-analytics.example with the invoice number. Refunds are approved by the Billing team.', st['Normal'])]
if not v1:
    story += [Paragraph('4. Changes in this version', st['Heading2']),
              Paragraph('The refund window for Monthly and Annual plans is now 30 days, and processing is faster.', st['Normal'])]
doc.build(story)
