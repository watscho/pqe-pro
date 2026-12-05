# Delivery lab UI

Visual thesis: a quiet engineering workspace with warm neutral surfaces, ink typography, one blue accent, aligned columns, and response timelines as its visual anchor.

Content plan: experiment controls, the B/C/D comparison workspace, product rows, then expandable resource observations and the evidence boundary.

Interaction thesis: reveal a complete root page together; update delivery in place without moving rows; animate measured timeline widths briefly, respecting reduced motion. Controls remain keyboard accessible and each variant uses the same rendering path.

The UI reports DOM commit separately from paint. The default catalog is seeded synthetic data read from real local PostgreSQL, without image loading so the experiment measures data delivery. The route/source label identifies PostgreSQL or the explicitly selected historical fixture mode. Real database qualification is recorded separately from timings; the UI does not imply production authentication or a delivery-provider cancellation guarantee.
