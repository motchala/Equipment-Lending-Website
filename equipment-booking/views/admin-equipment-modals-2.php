<!-- MODAL: MANUAL RETURN (does not require the borrower's QR code) -->
<div class="ps-modal-backdrop" id="ps-return-modal">
    <div class="ps-modal ps-modal--sm">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--maroon">
                <span class="material-symbols-outlined">assignment_return</span>
            </div>
            <h3>Manual Return</h3>
            <button class="ps-modal-close" data-action="ps-close-modal" data-modal="ps-return-modal">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <form id="manual-return-form" method="post" action="equipment-booking/api/manual-return.php">
                <?= csrf_field() ?>
                <input type="hidden" id="manual-return-request-id" name="request_id">
                <div class="ps-req-summary">
                    <div class="ps-req-sum-row"><span class="ps-rsl">Borrower</span><span class="ps-rsv" style="font-weight:600">—</span></div>
                    <div class="ps-req-sum-row"><span class="ps-rsl">Student ID</span><span class="ps-rsv">—</span></div>
                    <div class="ps-req-sum-row"><span class="ps-rsl">Equipment</span><span class="ps-rsv">—</span></div>
                    <div class="ps-req-sum-row"><span class="ps-rsl">Due Date</span><span class="ps-rsv" style="color:var(--danger);font-weight:600">—</span></div>
                </div>
                <div class="ps-form-group">
                    <label class="ps-form-label">Return Condition</label>
                    <input type="hidden" id="manual-return-condition-value" name="return_condition" value="Good">
                    <select class="ps-form-control" id="manual-return-condition">
                        <option>Good — No visible damage</option>
                        <option>Fair — Minor wear</option>
                        <option>Damaged — Needs repair</option>
                        <option>Missing — Item not returned</option>
                    </select>
                    <div style="font-size:12px;color:var(--text-light);margin-top:6px">"Damaged" or "Missing" is recorded on this return and the faculty is sent a notice.</div>
                </div>
                <div class="ps-form-group">
                    <label class="ps-form-label">Admin Notes <span style="font-size:11px;color:var(--text-light)">(optional)</span></label>
                    <textarea class="ps-form-control" id="manual-return-notes" name="admin_notes" rows="2" maxlength="2000" placeholder="Any notes about the return..."></textarea>
                </div>
                <div class="ps-alert ps-alert--info" style="margin:0">
                    <span class="material-symbols-outlined">info</span>
                    Recording this manual return updates the stock count and closes this request. No faculty QR code is required.
                </div>
            </form>
        </div>
        <div class="ps-modal-foot">
            <button class="ps-btn ps-btn--ghost" data-action="ps-close-modal" data-modal="ps-return-modal">Cancel</button>
            <button type="submit" form="manual-return-form" class="ps-btn ps-btn--primary" id="manual-return-confirm-btn">
                <span class="material-symbols-outlined">check</span> Record Manual Return
            </button>
        </div>
    </div>
</div>

<!-- MODAL: SEND OVERDUE NOTICE -->
<div class="ps-modal-backdrop" id="ps-notice-modal">
    <div class="ps-modal">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--warning">
                <span class="material-symbols-outlined">mail</span>
            </div>
            <h3>Send Overdue Notice</h3>
            <button class="ps-modal-close" data-action="ps-close-modal" data-modal="ps-notice-modal">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <form id="overdue-notice-form" method="post" action="equipment-booking/api/send-overdue-notice.php">
                <?= csrf_field() ?>
                <input type="hidden" id="overdue-notice-request-id" name="request_id">
            </form>
            <div class="ps-req-summary" style="margin-bottom:1rem">
                <div class="ps-req-sum-row"><span class="ps-rsl">Borrower</span><span class="ps-rsv" style="font-weight:600">—</span></div>
                <div class="ps-req-sum-row"><span class="ps-rsl">Student ID</span><span class="ps-rsv">—</span></div>
                <div class="ps-req-sum-row"><span class="ps-rsl">Equipment</span><span class="ps-rsv">—</span></div>
                <div class="ps-req-sum-row"><span class="ps-rsl">Late By</span><span class="ps-rsv" style="color:var(--danger);font-weight:600">—</span></div>
            </div>
            <div id="overdue-notice-history-alert" style="display:none;padding:8px 12px;border-radius:6px;margin-bottom:1rem;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font-size:12px;">
                <span class="material-symbols-outlined" style="font-size:15px;vertical-align:middle;margin-right:4px;">info</span>
                <span id="overdue-notice-history-text"></span>
            </div>
            <div class="ps-form-group">
                <label class="ps-form-label">Message Preview</label>
                <div class="ps-notice-preview" id="overdue-notice-preview">Dear [Borrower Name],

                    This is a reminder that the following item borrowed from the PUPSync Equipment Lending System is now overdue:

                    • Item: [Equipment Name]
                    • Due Date: [Due Date]
                    • Late By: [Duration]

                    Please return the item as soon as possible to avoid further penalties.

                    Thank you,
                    PUPSync Admin — Biñan Campus</div>
            </div>
            <div class="ps-form-group">
                <label class="ps-form-label">Delivery</label>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;margin-top:6px">
                    <input type="checkbox" checked disabled> Send to the borrower’s PUPSync notification inbox
                </label>
            </div>
        </div>
        <div class="ps-modal-foot">
            <button class="ps-btn ps-btn--ghost" data-action="ps-close-modal" data-modal="ps-notice-modal">Cancel</button>
            <button type="submit" form="overdue-notice-form" class="ps-btn ps-btn--primary" id="overdue-notice-send-btn">
                <span class="material-symbols-outlined">send</span> Send Notice
            </button>
        </div>
    </div>
</div>

<!-- MODAL: REQUEST DETAIL -->
<div class="ps-modal-backdrop" id="ps-req-detail-modal">
    <div class="ps-modal ps-modal--lg">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--maroon">
                <span class="material-symbols-outlined">assignment</span>
            </div>
            <h3>Request Details</h3>
            <button class="ps-modal-close" data-action="ps-close-modal" data-modal="ps-req-detail-modal">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <input type="hidden" id="detail-request-id" value="">
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:1.25rem">
                <span class="ps-badge ps-badge--waiting ps-badge--dot" id="detail-status-badge" style="font-size:12px;padding:4px 12px">Waiting for Approval</span>
                <span style="font-size:11.5px;color:var(--text-light)">Submitted: <span id="detail-submitted">—</span></span>
            </div>
            <div class="ps-detail-grid" style="margin-bottom:1.25rem">
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Requester</div>
                    <div class="ps-detail-value" id="detail-requester" style="font-weight:600">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Requester Type</div>
                    <div class="ps-detail-value" id="detail-req-type">Faculty</div>
                </div>
                <div class="ps-detail-item" id="detail-student-course-item" hidden>
                    <div class="ps-detail-label">Student Course</div>
                    <div class="ps-detail-value" id="detail-student-course">—</div>
                </div>
                <div class="ps-detail-item" id="detail-authorizer-item" hidden>
                    <div class="ps-detail-label">Authorized by faculty</div>
                    <div class="ps-detail-value" id="detail-authorizer">—</div>
                </div>
                <div class="ps-detail-item" id="detail-pickup-item" hidden>
                    <div class="ps-detail-label">Pick-up by (student)</div>
                    <div class="ps-detail-value" id="detail-pickup">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Facility</div>
                    <div class="ps-detail-value" id="detail-room" style="font-size:12px">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Equipment</div>
                    <div class="ps-detail-value" id="detail-equipment" style="font-weight:600">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Quantity</div>
                    <div class="ps-detail-value">1</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Date Needed</div>
                    <div class="ps-detail-value" id="detail-date-needed" style="font-weight:600">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Return By</div>
                    <div class="ps-detail-value" id="detail-return-by">—</div>
                </div>
                <div class="ps-detail-item">
                    <div class="ps-detail-label">Condition</div>
                    <div class="ps-detail-value"><span class="ps-badge ps-badge--dot ps-badge--active" id="detail-condition-badge">Good</span></div>
                </div>
            </div>
            <div class="ps-form-group">
                <label class="ps-form-label">Instructor / Assigned To</label>
                <div id="detail-instructor" style="background:var(--secondary-cream);border-radius:8px;padding:0.75rem;font-size:12.5px;color:var(--text-dark);border:1px solid var(--khaki-border)">—</div>
            </div>
            <div style="background:var(--secondary-cream);border-radius:10px;padding:0.85rem;font-size:12px;color:var(--text-light);border:1px solid var(--khaki-border)">
                <strong style="color:var(--text-dark)">Arbitration Status:</strong> <span id="detail-arb-status">Pending review.</span>
            </div>
        </div>
        <div class="ps-modal-foot">
            <button class="ps-btn ps-btn--ghost" data-action="ps-close-modal" data-modal="ps-req-detail-modal">Close</button>
            <button class="ps-btn ps-btn--danger" id="ps-detail-decline-btn" data-action="ps-switch-modal" data-close="ps-req-detail-modal" data-open="ps-decline-modal">
                <span class="material-symbols-outlined">close</span> Decline
            </button>
            <button class="ps-btn ps-btn--success" id="ps-detail-approve-btn" data-action="ps-switch-modal" data-close="ps-req-detail-modal" data-open="ps-approve-modal">
                <span class="material-symbols-outlined">check</span> Approve
            </button>
        </div>
    </div>
</div>

<!-- DRAWER: REQUEST DETAILS (Equipment > Loans). ONE drawer, ONE layout, for every row: a waiting request
         (opened by its Review button, its #ID, or the notification's "View in Loans") and any other loan
         (opened by View or its #ID). Only the footer differs: Approve / Decline appear for a waiting request
         and nowhere else, so this is the only place a request is decided (the table rows have no such buttons).
         Reuses the ps-modal-backdrop open/close mechanism (psOpenModal / psCloseModal, backdrop click, Esc).
         Approve / Decline open the existing confirm screens; data-req-id is set by the drawer script
         (admin-dashboard.js, "loan drawer") each time it opens. Rows are .ps-ld-row; optional rows start hidden. -->
<div class="ps-modal-backdrop ps-drawer-backdrop" id="ps-loan-drawer">
    <aside class="ps-drawer" role="dialog" aria-modal="true" aria-labelledby="ps-ld-title">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--maroon">
                <span class="material-symbols-outlined">assignment</span>
            </div>
            <h3 id="ps-ld-title">Request <span id="ps-ld-no">#0000</span></h3>
            <button type="button" class="ps-modal-close" data-action="ps-close-modal" data-modal="ps-loan-drawer" aria-label="Close">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-drawer-body">
            <div class="ps-drawer-status">
                <span class="ps-badge ps-badge--dot ps-badge--active" id="ps-ld-status">Active</span>
                <span class="ps-drawer-muted">Submitted <span id="ps-ld-submitted">—</span></span>
            </div>

            <section class="ps-drawer-sec" id="ps-ld-doc-sec">
                <h4>Request letter</h4>
                <div class="ps-doc-card" id="ps-ld-doc">
                    <div class="ps-doc-card__icon"><span class="material-symbols-outlined" id="ps-ld-doc-icon">draft</span></div>
                    <div class="ps-doc-card__meta">
                        <div class="ps-doc-card__name" id="ps-ld-doc-name">—</div>
                        <div class="ps-drawer-muted" id="ps-ld-doc-kind">—</div>
                    </div>
                    <div class="ps-doc-card__btns">
                        <a class="ps-btn ps-btn--primary ps-btn--sm" id="ps-ld-doc-open" href="#" target="_blank" rel="noopener noreferrer">
                            <span class="material-symbols-outlined">open_in_new</span> Open
                        </a>
                        <a class="ps-btn ps-btn--outline ps-btn--sm" id="ps-ld-doc-dl" href="#" download aria-label="Download">
                            <span class="material-symbols-outlined">download</span>
                        </a>
                    </div>
                </div>
                <div class="ps-doc-preview" id="ps-ld-doc-preview" hidden>
                    <img id="ps-ld-doc-img" alt="Request letter preview">
                </div>
                <div class="ps-doc-none" id="ps-ld-doc-none" hidden>
                    <span class="material-symbols-outlined">warning</span>
                    <span>No request letter attached.</span>
                </div>
            </section>

            <section class="ps-drawer-sec">
                <h4>Equipment</h4>
                <div class="ps-ld-list">
                    <div class="ps-ld-row"><span>Item</span><strong id="ps-ld-item">—</strong></div>
                    <div class="ps-ld-row"><span>Used in</span><strong id="ps-ld-room">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-cond-row" hidden><span>Condition</span><strong id="ps-ld-cond">—</strong></div>
                </div>
            </section>

            <section class="ps-drawer-sec">
                <h4>Schedule</h4>
                <div class="ps-ld-list">
                    <div class="ps-ld-row"><span>Starts</span><strong id="ps-ld-start">—</strong></div>
                    <div class="ps-ld-row"><span>Return by</span><strong id="ps-ld-due">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-ext-row" hidden><span>Extended</span><strong id="ps-ld-ext">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-returned-row" hidden><span>Returned</span><strong id="ps-ld-returned">—</strong></div>
                </div>
            </section>

            <section class="ps-drawer-sec">
                <h4>Borrower</h4>
                <div class="ps-ld-list">
                    <div class="ps-ld-row"><span>Name</span><strong id="ps-ld-who">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-course-row" hidden><span>Course</span><strong id="ps-ld-course">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-auth-row" hidden><span>Authorized by</span><strong id="ps-ld-auth">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-pickup-row" hidden><span>Collected by</span><strong id="ps-ld-pickup">—</strong></div>
                </div>
            </section>

            <section class="ps-drawer-sec" id="ps-ld-handling-sec" hidden>
                <h4>Handling</h4>
                <div class="ps-ld-list">
                    <div class="ps-ld-row" id="ps-ld-by-row" hidden><span id="ps-ld-by-label">Approved by</span><strong id="ps-ld-by">—</strong></div>
                    <div class="ps-ld-row" id="ps-ld-notice-row" hidden><span>Overdue notices</span><strong id="ps-ld-notice">—</strong></div>
                    <div class="ps-ld-row ps-ld-row--stack" id="ps-ld-note-row" hidden><span title="Internal: not visible to faculty">Internal note</span><strong id="ps-ld-note">—</strong></div>
                </div>
            </section>
        </div>
        <div class="ps-drawer-foot">
            <button class="ps-btn ps-btn--ghost" type="button" data-action="ps-close-modal" data-modal="ps-loan-drawer">Close</button>
            <button class="ps-btn ps-btn--danger" type="button" data-action="ps-open-modal" data-modal="ps-decline-modal" data-appr-decide="decline" data-req-id="" hidden>
                <span class="material-symbols-outlined">close</span> Decline
            </button>
            <button class="ps-btn ps-btn--success" type="button" data-action="ps-open-modal" data-modal="ps-approve-modal" data-appr-decide="approve" data-req-id="" hidden>
                <span class="material-symbols-outlined">check</span> Approve
            </button>
        </div>
    </aside>
</div>

<!-- MODAL: ASK WHETHER TO APPROVE EVERY ITEM OF A MULTI-ITEM REQUEST (opens when Approve is clicked on one of them) -->
<div class="ps-modal-backdrop" id="eq-bundle-choice-modal">
    <div class="ps-modal ps-modal--sm">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--success">
                <span class="material-symbols-outlined">done_all</span>
            </div>
            <h3>Approve all items?</h3>
            <button class="ps-modal-close" type="button" data-action="ps-close-modal" data-modal="eq-bundle-choice-modal" aria-label="Close">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <p class="ps-form-hint eqbc-hint">This borrower requested these items together as a bundle. Approve all at once, or review each one individually.</p>
            <ul class="eqbc-item-list" id="eq-bundle-choice-items"></ul>
        </div>
        <div class="ps-modal-foot eqbc-foot">
            <button class="ps-btn ps-btn--ghost eqbc-btn-individual" type="button" id="eq-bundle-choice-no">
                <span class="material-symbols-outlined">list</span>
                Review individually
            </button>
            <button class="ps-btn ps-btn--success eqbc-btn-all" type="button" id="eq-bundle-choice-yes">
                <span class="material-symbols-outlined">done_all</span>
                Approve all
            </button>
        </div>
    </div>
</div>

<!-- MODAL: APPROVE ALL PENDING ITEMS IN A BORROW BUNDLE -->
<div class="ps-modal-backdrop" id="eq-bundle-approve-modal">
    <div class="ps-modal ps-modal--sm">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--success">
                <span class="material-symbols-outlined">done_all</span>
            </div>
            <h3>Approve Bundle</h3>
            <button class="ps-modal-close" type="button" data-action="ps-close-modal" data-modal="eq-bundle-approve-modal" aria-label="Close">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <input type="hidden" id="eq-bundle-approve-id" value="">
            <div id="eq-bundle-approve-alert" class="ps-inline-alert" style="display:none;margin-bottom:.85rem;padding:.6rem .8rem;border-radius:8px;font-size:12.5px"></div>
            <p class="ps-form-hint" style="margin-top:0">This approves every request still pending in this bundle. Individual declines remain available from each row. The borrower will receive one Claim Bundle QR.</p>
            <div class="ps-req-summary" id="eq-bundle-approve-items"></div>
        </div>
        <div class="ps-modal-foot">
            <button class="ps-btn ps-btn--ghost" type="button" data-action="ps-close-modal" data-modal="eq-bundle-approve-modal">Cancel</button>
            <button class="ps-btn ps-btn--success" type="button" id="eq-bundle-approve-confirm" disabled>
                <span class="material-symbols-outlined">done_all</span> Approve Bundle
            </button>
        </div>
    </div>
</div>

<!-- MODAL: MANUAL CLAIM (Pickup tab — no borrower QR code available) -->
<div class="ps-modal-backdrop" id="ps-manual-claim-modal">
    <div class="ps-modal ps-modal--sm">
        <div class="ps-modal-head">
            <div class="ps-modal-head-icon ps-mhi--success">
                <span class="material-symbols-outlined">move_to_inbox</span>
            </div>
            <h3>Manual Claim</h3>
            <button class="ps-modal-close" data-action="ps-close-modal" data-modal="ps-manual-claim-modal"
                aria-label="Close">
                <span class="material-symbols-outlined">close</span>
            </button>
        </div>
        <div class="ps-modal-body">
            <input type="hidden" id="manual-claim-request-id" value="">
            <div id="ps-manual-claim-alert" class="ps-inline-alert"
                style="display:none;margin-bottom:.85rem;padding:.6rem .8rem;border-radius:8px;font-size:12.5px"></div>

            <div class="ps-req-summary">
                <div class="ps-req-sum-row"><span class="ps-rsl">Borrower</span><span class="ps-rsv" id="mc-borrower" style="font-weight:600">—</span></div>
                <div class="ps-req-sum-row"><span class="ps-rsl">Equipment</span><span class="ps-rsv" id="mc-equipment">—</span></div>
                <div class="ps-req-sum-row"><span class="ps-rsl">Due Date</span><span class="ps-rsv" id="mc-due">—</span></div>
            </div>

            <div class="ps-form-group" style="margin-top:1rem">
                <label class="ps-form-label">Units to hand over</label>
                <div style="display:flex;align-items:center;gap:8px">
                    <button type="button" id="mc-qty-dec"
                        style="width:30px;height:30px;border:1px solid var(--border);border-radius:6px;background:var(--surface-2);font-size:1.1rem;cursor:pointer;line-height:1">−</button>
                    <input type="number" id="mc-qty" min="0" max="1" value="1"
                        style="width:56px;text-align:center;border:1px solid var(--border);border-radius:6px;padding:.35rem;font-size:.95rem">
                    <button type="button" id="mc-qty-inc"
                        style="width:30px;height:30px;border:1px solid var(--border);border-radius:6px;background:var(--surface-2);font-size:1.1rem;cursor:pointer;line-height:1">+</button>
                    <span id="mc-qty-of" style="font-size:.82rem;color:var(--text-light)">of 1</span>
                </div>
                <div class="ps-form-hint">Set to 0 if nothing is being handed over (will decline the request).</div>
            </div>

            <div class="ps-form-group" id="mc-withheld-wrap" style="display:none">
                <label class="ps-form-label">Condition of withheld units</label>
                <select class="ps-form-control" id="mc-withheld-cond">
                    <option value="Good">Good — available, just not given now</option>
                    <option value="Damaged">Damaged — needs repair</option>
                    <option value="Missing">Missing — cannot be located</option>
                </select>
            </div>

            <div class="ps-form-group" id="mc-reason-wrap" style="display:none">
                <label class="ps-form-label">Reason for withholding <span style="font-size:11px;color:var(--text-light)">(required)</span></label>
                <textarea class="ps-form-control" id="mc-reason" rows="2" maxlength="500"
                    placeholder="e.g. Unit set aside for scheduled maintenance..."></textarea>
            </div>

            <div class="ps-alert ps-alert--info" style="margin:0">
                <span class="material-symbols-outlined">info</span>
                Records the handover without a QR scan. Use this only when the borrower's claim QR is unavailable.
            </div>
        </div>
        <div class="ps-modal-foot">
            <button class="ps-btn ps-btn--ghost" data-action="ps-close-modal"
                data-modal="ps-manual-claim-modal">Cancel</button>
            <button type="button" class="ps-btn ps-btn--success" id="manual-claim-confirm-btn">
                <span class="material-symbols-outlined">check</span> Record Handover
            </button>
        </div>
    </div>
</div>