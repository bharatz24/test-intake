## Summary

<!-- What does this change do and why? -->

## Error handling checklist (error-handling-spec.md §10)

- [ ] Invalid input returns `VALIDATION_FAILED` with field details
- [ ] Unauthorized access returns `FORBIDDEN` / `NOT_FOUND`, not data
- [ ] Duplicate insert returns `CONFLICT`, not 500
- [ ] Database down returns `DATABASE_UNAVAILABLE` and the UI shows a retry option
- [ ] Outbound call timeout is set and tested
- [ ] Claude API calls stream or run as background jobs if they can exceed 30 s
- [ ] No stack traces, SQL, or secrets in any client response
- [ ] Error logs include `requestId`
- [ ] React screen survives a thrown render error (error boundary)
- [ ] Any new error code was added to spec §3 and the skill catalog
- [ ] `node scripts/spec-review/spec-review.mjs` passes locally
