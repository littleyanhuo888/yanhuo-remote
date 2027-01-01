package control

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// automationWeekdayRule is one BYDAY token. ordinal is zero for plain
// weekdays (MO), positive for 1MO-style rules, and negative for -1MO.
type automationWeekdayRule struct {
	weekday time.Weekday
	ordinal int
}

type automationRecurrence struct {
	freq       string
	interval   int
	count      int
	until      *time.Time
	byWeekdays []automationWeekdayRule
	byHours    []int
	byMinutes  []int
	bySeconds  []int
	byMonthDay []int
	byMonth    []int
	byYearDay  []int
	byWeekNo   []int
	bySetPos   []int
}

var automationWeekdayNames = map[string]time.Weekday{
	"MO": time.Monday,
	"TU": time.Tuesday,
	"WE": time.Wednesday,
	"TH": time.Thursday,
	"FR": time.Friday,
	"SA": time.Saturday,
	"SU": time.Sunday,
}

func automationParseIntList(value string, min, max int, forbidZero bool) ([]int, error) {
	parts := strings.Split(value, ",")
	out := make([]int, 0, len(parts))
	for _, part := range parts {
		n, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil || n < min || n > max || (forbidZero && n == 0) {
			return nil, fmt.Errorf("invalid integer list %q", value)
		}
		out = append(out, n)
	}
	sort.Ints(out)
	return out, nil
}

func automationParseUntil(value string) (time.Time, error) {
	value = strings.TrimSpace(value)
	layouts := []string{"20060102T150405Z0700", "20060102T150405Z", "20060102T150405", "20060102"}
	var last error
	for _, layout := range layouts {
		parsed, err := time.Parse(layout, value)
		if err == nil {
			return parsed.UTC(), nil
		}
		last = err
	}
	return time.Time{}, last
}

func automationParseWeekdayToken(token string) (automationWeekdayRule, error) {
	token = strings.ToUpper(strings.TrimSpace(token))
	if len(token) < 2 {
		return automationWeekdayRule{}, fmt.Errorf("unsupported BYDAY token %q", token)
	}
	suffix := token[len(token)-2:]
	weekday, ok := automationWeekdayNames[suffix]
	if !ok {
		return automationWeekdayRule{}, fmt.Errorf("unsupported BYDAY token %q", token)
	}
	prefix := strings.TrimSpace(token[:len(token)-2])
	if prefix == "" {
		return automationWeekdayRule{weekday: weekday}, nil
	}
	ordinal, err := strconv.Atoi(prefix)
	if err != nil || ordinal == 0 || ordinal < -53 || ordinal > 53 {
		return automationWeekdayRule{}, fmt.Errorf("unsupported BYDAY token %q", token)
	}
	return automationWeekdayRule{weekday: weekday, ordinal: ordinal}, nil
}

// parseAutomationRRule parses the RFC-5545 subset used by upstream's rrule.js
// schedules. Validation is intentionally strict: an unsupported misspelling
// must not silently become a different automation cadence.
func parseAutomationRRule(body string) (*automationRecurrence, error) {
	body = strings.TrimSpace(body)
	if body == "" || len(body) > 500 || strings.ContainsAny(body, "\r\n\x00") {
		return nil, fmt.Errorf("rrule must be a single RRULE body of at most 500 characters")
	}
	rule := &automationRecurrence{interval: 1}
	seen := map[string]bool{}
	for _, segment := range strings.Split(body, ";") {
		segment = strings.TrimSpace(segment)
		if segment == "" {
			continue
		}
		key, value, ok := strings.Cut(segment, "=")
		if !ok {
			return nil, fmt.Errorf("rrule segment %q is not key=value", segment)
		}
		key = strings.ToUpper(strings.TrimSpace(key))
		value = strings.TrimSpace(value)
		if key == "" || value == "" || seen[key] {
			return nil, fmt.Errorf("invalid or duplicate rrule parameter %q", key)
		}
		seen[key] = true
		switch key {
		case "FREQ":
			rule.freq = strings.ToUpper(value)
		case "INTERVAL":
			n, err := strconv.Atoi(value)
			if err != nil || n < 1 || n > 1000 {
				return nil, fmt.Errorf("INTERVAL must be between 1 and 1000")
			}
			rule.interval = n
		case "COUNT":
			n, err := strconv.Atoi(value)
			if err != nil || n < 1 || n > 100000 {
				return nil, fmt.Errorf("COUNT must be between 1 and 100000")
			}
			rule.count = n
		case "UNTIL":
			until, err := automationParseUntil(value)
			if err != nil {
				return nil, fmt.Errorf("UNTIL is invalid")
			}
			rule.until = &until
		case "BYDAY":
			for _, token := range strings.Split(value, ",") {
				weekday, err := automationParseWeekdayToken(token)
				if err != nil {
					return nil, err
				}
				rule.byWeekdays = append(rule.byWeekdays, weekday)
			}
		case "BYHOUR":
			values, err := automationParseIntList(value, 0, 23, false)
			if err != nil {
				return nil, fmt.Errorf("BYHOUR is invalid")
			}
			rule.byHours = values
		case "BYMINUTE":
			values, err := automationParseIntList(value, 0, 59, false)
			if err != nil {
				return nil, fmt.Errorf("BYMINUTE is invalid")
			}
			rule.byMinutes = values
		case "BYSECOND":
			values, err := automationParseIntList(value, 0, 60, false)
			if err != nil {
				return nil, fmt.Errorf("BYSECOND is invalid")
			}
			rule.bySeconds = values
		case "BYMONTHDAY":
			values, err := automationParseIntList(value, -31, 31, true)
			if err != nil {
				return nil, fmt.Errorf("BYMONTHDAY is invalid")
			}
			rule.byMonthDay = values
		case "BYMONTH":
			values, err := automationParseIntList(value, 1, 12, false)
			if err != nil {
				return nil, fmt.Errorf("BYMONTH is invalid")
			}
			rule.byMonth = values
		case "BYYEARDAY":
			values, err := automationParseIntList(value, -366, 366, true)
			if err != nil {
				return nil, fmt.Errorf("BYYEARDAY is invalid")
			}
			rule.byYearDay = values
		case "BYWEEKNO":
			values, err := automationParseIntList(value, -53, 53, true)
			if err != nil {
				return nil, fmt.Errorf("BYWEEKNO is invalid")
			}
			rule.byWeekNo = values
		case "BYSETPOS":
			values, err := automationParseIntList(value, -366, 366, true)
			if err != nil {
				return nil, fmt.Errorf("BYSETPOS is invalid")
			}
			rule.bySetPos = values
		case "WKST":
			if _, err := automationParseWeekdayToken(value); err != nil {
				return nil, fmt.Errorf("WKST is invalid")
			}
		default:
			return nil, fmt.Errorf("unsupported rrule parameter %q", key)
		}
	}
	switch rule.freq {
	case "SECONDLY", "MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY":
	default:
		return nil, fmt.Errorf("FREQ is required")
	}
	return rule, nil
}

func automationIntsContain(values []int, needle int) bool {
	index := sort.SearchInts(values, needle)
	return index < len(values) && values[index] == needle
}

func automationTimeList(values []int, fallback int) []int {
	if len(values) > 0 {
		return values
	}
	return []int{fallback}
}

func automationMonthAllowed(rule *automationRecurrence, month time.Month) bool {
	return len(rule.byMonth) == 0 || automationIntsContain(rule.byMonth, int(month))
}

func automationDaysInMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

func automationMonthDayMatches(values []int, day time.Time) bool {
	if len(values) == 0 {
		return true
	}
	daysInMonth := automationDaysInMonth(day.Year(), day.Month())
	for _, value := range values {
		resolved := value
		if value < 0 {
			resolved = daysInMonth + value + 1
		}
		if resolved == day.Day() {
			return true
		}
	}
	return false
}

func automationPlainWeekdayRules(rule *automationRecurrence) []time.Weekday {
	out := []time.Weekday{}
	for _, weekday := range rule.byWeekdays {
		if weekday.ordinal == 0 {
			out = append(out, weekday.weekday)
		}
	}
	return out
}

func automationWeekdayRuleMatchesOnDate(weekday automationWeekdayRule, day time.Time) bool {
	if day.Weekday() != weekday.weekday {
		return false
	}
	if weekday.ordinal == 0 {
		return true
	}
	daysInMonth := automationDaysInMonth(day.Year(), day.Month())
	if weekday.ordinal > 0 {
		occurrence := 0
		for dom := 1; dom <= day.Day(); dom++ {
			if time.Date(day.Year(), day.Month(), dom, 0, 0, 0, 0, time.UTC).Weekday() == weekday.weekday {
				occurrence++
			}
		}
		return occurrence == weekday.ordinal
	}
	occurrenceFromEnd := 0
	for dom := daysInMonth; dom >= day.Day(); dom-- {
		if time.Date(day.Year(), day.Month(), dom, 0, 0, 0, 0, time.UTC).Weekday() == weekday.weekday {
			occurrenceFromEnd++
		}
	}
	return occurrenceFromEnd == -weekday.ordinal
}

func automationAnyWeekdayRuleMatches(rule *automationRecurrence, day time.Time) bool {
	if len(rule.byWeekdays) == 0 {
		return true
	}
	for _, weekday := range rule.byWeekdays {
		if automationWeekdayRuleMatchesOnDate(weekday, day) {
			return true
		}
	}
	return false
}

func automationMonthCandidateDays(rule *automationRecurrence, start, monthStart time.Time) map[int]bool {
	year, month := monthStart.Year(), monthStart.Month()
	daysInMonth := automationDaysInMonth(year, month)
	selected := map[int]bool{}
	hasDateRule := false
	if len(rule.byMonthDay) > 0 {
		hasDateRule = true
		for _, value := range rule.byMonthDay {
			resolved := value
			if value < 0 {
				resolved = daysInMonth + value + 1
			}
			if resolved >= 1 && resolved <= daysInMonth {
				selected[resolved] = true
			}
		}
	}
	if len(rule.byWeekdays) > 0 {
		hasDateRule = true
		for dom := 1; dom <= daysInMonth; dom++ {
			day := time.Date(year, month, dom, 0, 0, 0, 0, time.UTC)
			if automationAnyWeekdayRuleMatches(rule, day) {
				selected[dom] = true
			}
		}
	}
	if !hasDateRule {
		if start.Day() <= daysInMonth {
			selected[start.Day()] = true
		}
	}
	if len(rule.bySetPos) == 0 || len(selected) == 0 {
		return selected
	}
	dates := make([]int, 0, len(selected))
	for day := range selected {
		dates = append(dates, day)
	}
	sort.Ints(dates)
	positioned := map[int]bool{}
	for _, position := range rule.bySetPos {
		index := position - 1
		if position < 0 {
			index = len(dates) + position
		}
		if index >= 0 && index < len(dates) {
			positioned[dates[index]] = true
		}
	}
	return positioned
}

func automationDayMatches(rule *automationRecurrence, start, day time.Time) bool {
	if !automationMonthAllowed(rule, day.Month()) {
		return false
	}
	switch rule.freq {
	case "DAILY":
		startDay := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, time.UTC)
		thisDay := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
		if int(thisDay.Sub(startDay).Hours()/24)%rule.interval != 0 {
			return false
		}
		// For DAILY, BYDAY/BYMONTHDAY are limits rather than date expansion.
		if len(rule.byWeekdays) > 0 && !automationAnyWeekdayRuleMatches(rule, day) {
			return false
		}
		return automationMonthDayMatches(rule.byMonthDay, day)
	case "WEEKLY":
		plain := automationPlainWeekdayRules(rule)
		if len(plain) > 0 {
			matched := false
			for _, weekday := range plain {
				if day.Weekday() == weekday {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		} else if day.Weekday() != start.Weekday() {
			return false
		}
		startWeek := automationWeekStart(start)
		thisWeek := automationWeekStart(day)
		weeks := int(thisWeek.Sub(startWeek).Hours() / (24 * 7))
		return weeks >= 0 && weeks%rule.interval == 0 && automationMonthDayMatches(rule.byMonthDay, day)
	case "MONTHLY":
		monthDelta := (day.Year()-start.Year())*12 + int(day.Month()) - int(start.Month())
		if monthDelta < 0 || monthDelta%rule.interval != 0 {
			return false
		}
		monthStart := time.Date(day.Year(), day.Month(), 1, 0, 0, 0, 0, time.UTC)
		return automationMonthCandidateDays(rule, start, monthStart)[day.Day()]
	case "YEARLY":
		yearDelta := day.Year() - start.Year()
		if yearDelta < 0 || yearDelta%rule.interval != 0 {
			return false
		}
		// With no date-expanding rule at all, YEARLY is the anniversary of
		// dtstart. Once BYMONTH/BYMONTHDAY/BYDAY enters, those rules expand in
		// each accepted month, with dtstart's day as the default inside a month.
		if len(rule.byMonthDay) == 0 && len(rule.byWeekdays) == 0 && len(rule.byYearDay) == 0 {
			if len(rule.byMonth) == 0 {
				return day.Month() == start.Month() && day.Day() == start.Day()
			}
			return day.Day() == start.Day()
		}
		if len(rule.byYearDay) > 0 {
			yearStart := time.Date(day.Year(), 1, 1, 0, 0, 0, 0, time.UTC)
			dayOfYear := int(day.Sub(yearStart).Hours()/24) + 1
			daysInYear := 365
			if day.Month() > time.February && time.Date(day.Year(), 3, 1, 0, 0, 0, 0, time.UTC).Sub(time.Date(day.Year(), 2, 1, 0, 0, 0, 0, time.UTC)).Hours() == 29*24 {
				daysInYear = 366
			}
			for _, value := range rule.byYearDay {
				resolved := value
				if value < 0 {
					resolved = daysInYear + value + 1
				}
				if resolved == dayOfYear {
					return true
				}
			}
			if len(rule.byMonthDay) == 0 && len(rule.byWeekdays) == 0 {
				return false
			}
		}
		monthStart := time.Date(day.Year(), day.Month(), 1, 0, 0, 0, 0, time.UTC)
		return automationMonthCandidateDays(rule, start, monthStart)[day.Day()]
	default:
		return false
	}
}

func automationWeekStart(day time.Time) time.Time {
	midnight := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
	for midnight.Weekday() != time.Monday {
		midnight = midnight.AddDate(0, 0, -1)
	}
	return midnight
}

func automationCandidateTimesOnDay(rule *automationRecurrence, start, day time.Time) []time.Time {
	hours := automationTimeList(rule.byHours, start.Hour())
	minutes := automationTimeList(rule.byMinutes, start.Minute())
	seconds := automationTimeList(rule.bySeconds, start.Second())
	out := make([]time.Time, 0, len(hours)*len(minutes)*len(seconds))
	for _, hour := range hours {
		for _, minute := range minutes {
			for _, second := range seconds {
				candidate := time.Date(day.Year(), day.Month(), day.Day(), hour, minute, second, 0, time.UTC)
				out = append(out, candidate)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Before(out[j]) })
	return out
}

func automationDateLimitsMatch(rule *automationRecurrence, candidate time.Time) bool {
	if !automationMonthAllowed(rule, candidate.Month()) {
		return false
	}
	if len(rule.byMonthDay) > 0 && !automationMonthDayMatches(rule.byMonthDay, candidate) {
		return false
	}
	if len(rule.byWeekdays) > 0 && !automationAnyWeekdayRuleMatches(rule, candidate) {
		return false
	}
	return true
}

func automationSubdailyCandidates(rule *automationRecurrence, start, base time.Time) []time.Time {
	if !automationDateLimitsMatch(rule, base) {
		return nil
	}
	switch rule.freq {
	case "SECONDLY":
		candidate := base
		if len(rule.byHours) > 0 && !automationIntsContain(rule.byHours, candidate.Hour()) {
			return nil
		}
		if len(rule.byMinutes) > 0 && !automationIntsContain(rule.byMinutes, candidate.Minute()) {
			return nil
		}
		if len(rule.bySeconds) > 0 && !automationIntsContain(rule.bySeconds, candidate.Second()) {
			return nil
		}
		return []time.Time{candidate}
	case "MINUTELY":
		if len(rule.byHours) > 0 && !automationIntsContain(rule.byHours, base.Hour()) {
			return nil
		}
		if len(rule.byMinutes) > 0 && !automationIntsContain(rule.byMinutes, base.Minute()) {
			return nil
		}
		seconds := automationTimeList(rule.bySeconds, start.Second())
		out := make([]time.Time, 0, len(seconds))
		for _, second := range seconds {
			out = append(out, time.Date(base.Year(), base.Month(), base.Day(), base.Hour(), base.Minute(), second, 0, time.UTC))
		}
		return out
	case "HOURLY":
		if len(rule.byHours) > 0 && !automationIntsContain(rule.byHours, base.Hour()) {
			return nil
		}
		minutes := automationTimeList(rule.byMinutes, start.Minute())
		seconds := automationTimeList(rule.bySeconds, start.Second())
		out := make([]time.Time, 0, len(minutes)*len(seconds))
		for _, minute := range minutes {
			for _, second := range seconds {
				out = append(out, time.Date(base.Year(), base.Month(), base.Day(), base.Hour(), minute, second, 0, time.UTC))
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Before(out[j]) })
		return out
	default:
		return nil
	}
}

// automationWallUTC converts a real timestamp to the wall-clock-as-UTC space
// rrule.js uses. Doing recurrence arithmetic there makes daily/monthly rules
// civil-time exact and keeps DST out of interval math.
func automationWallUTC(value time.Time, loc *time.Location) time.Time {
	zoned := value.In(loc)
	return time.Date(zoned.Year(), zoned.Month(), zoned.Day(), zoned.Hour(), zoned.Minute(), zoned.Second(), 0, time.UTC)
}

func automationWallToRealUTC(wall time.Time, loc *time.Location) time.Time {
	// time.Date chooses the first occurrence for an ambiguous fall-back wall
	// time, matching the upstream rrule.js+TZDate behavior relied on by the
	// recurrence contract tests.
	return time.Date(wall.Year(), wall.Month(), wall.Day(), wall.Hour(), wall.Minute(), wall.Second(), 0, loc).UTC()
}

func automationSubdailyNextOccurrence(rule *automationRecurrence, start, after time.Time) *time.Time {
	var step time.Duration
	var firstBlock time.Time
	switch rule.freq {
	case "SECONDLY":
		step = time.Duration(rule.interval) * time.Second
		firstBlock = start
	case "MINUTELY":
		step = time.Duration(rule.interval) * time.Minute
		firstBlock = time.Date(start.Year(), start.Month(), start.Day(), start.Hour(), start.Minute(), 0, 0, time.UTC)
	default:
		step = time.Duration(rule.interval) * time.Hour
		firstBlock = time.Date(start.Year(), start.Month(), start.Day(), start.Hour(), 0, 0, 0, time.UTC)
	}
	firstIndex := 0
	// Infinite rules can jump directly near `after`. Finite-count rules walk
	// from the beginning because the count is a count of expanded occurrences,
	// not of base frequency blocks.
	if rule.count == 0 && after.After(firstBlock) {
		elapsed := int(after.Sub(firstBlock) / step)
		firstIndex = elapsed - 2
		if firstIndex < 0 {
			firstIndex = 0
		}
	}
	seen := 0
	for index, blocks := firstIndex, 0; blocks < 200000; index, blocks = index+1, blocks+1 {
		base := firstBlock.Add(time.Duration(index) * step)
		if rule.until != nil && base.After(*rule.until) {
			return nil
		}
		candidates := automationSubdailyCandidates(rule, start, base)
		for _, candidate := range candidates {
			if candidate.Before(start) {
				continue
			}
			if rule.until != nil && candidate.After(*rule.until) {
				return nil
			}
			seen++
			if rule.count > 0 && seen > rule.count {
				return nil
			}
			if candidate.After(after) {
				return &candidate
			}
		}
	}
	return nil
}

func automationDailyOrLongerNextOccurrence(rule *automationRecurrence, start, after time.Time) *time.Time {
	seen := 0
	day := time.Date(start.Year(), start.Month(), start.Day(), 0, 0, 0, 0, time.UTC)
	// Two centuries is deliberately generous rather than infinite; malformed
	// combinations such as February 31 terminate instead of hanging a request.
	limit := start.AddDate(200, 0, 0)
	if rule.until != nil && rule.until.Before(limit) {
		limit = rule.until.AddDate(0, 0, 1)
	}
	for !day.After(limit) {
		if automationDayMatches(rule, start, day) {
			for _, candidate := range automationCandidateTimesOnDay(rule, start, day) {
				if candidate.Before(start) {
					continue
				}
				if rule.until != nil && candidate.After(*rule.until) {
					return nil
				}
				seen++
				if rule.count > 0 && seen > rule.count {
					return nil
				}
				if candidate.After(after) {
					return &candidate
				}
			}
		}
		day = day.AddDate(0, 0, 1)
	}
	return nil
}

// automationNextOccurrenceAfter returns the first occurrence strictly after
// `after`, interpreted as wall-clock recurrence in `timezone` exactly as the
// upstream rrule.js adapter does.
func automationNextOccurrenceAfter(rrule string, dtstart time.Time, timezone string, after time.Time) (*time.Time, error) {
	rule, err := parseAutomationRRule(rrule)
	if err != nil {
		return nil, err
	}
	loc, err := time.LoadLocation(strings.TrimSpace(timezone))
	if err != nil {
		return nil, fmt.Errorf("invalid IANA timezone name")
	}
	startWall := automationWallUTC(dtstart, loc).Truncate(time.Second)
	afterWall := automationWallUTC(after, loc).Truncate(time.Second)
	if afterWall.Before(startWall) {
		afterWall = startWall.Add(-time.Second)
	}

	var nextWall *time.Time
	if rule.freq == "SECONDLY" || rule.freq == "MINUTELY" || rule.freq == "HOURLY" {
		nextWall = automationSubdailyNextOccurrence(rule, startWall, afterWall)
	} else {
		nextWall = automationDailyOrLongerNextOccurrence(rule, startWall, afterWall)
	}
	if nextWall == nil {
		return nil, nil
	}
	real := automationWallToRealUTC(*nextWall, loc)
	return &real, nil
}

func automationNextOccurrences(rrule string, dtstart time.Time, timezone string, count int, after time.Time) ([]time.Time, error) {
	out := []time.Time{}
	cursor := after
	for len(out) < count {
		next, err := automationNextOccurrenceAfter(rrule, dtstart, timezone, cursor)
		if err != nil {
			return nil, err
		}
		if next == nil {
			break
		}
		out = append(out, *next)
		// Occurrence lookup is strict already; adding a second here would
		// incorrectly swallow FREQ=SECONDLY's immediate successor.
		cursor = *next
	}
	return out, nil
}

func automationHasFiniteRecurrence(rrule string) bool {
	parsed, err := parseAutomationRRule(rrule)
	return err == nil && (parsed.count > 0 || parsed.until != nil)
}

func automationSingleInt(values []int) (int, bool) {
	if len(values) != 1 {
		return 0, false
	}
	return values[0], true
}

func automationTimeDescription(hour, minute int) string {
	period := "AM"
	displayHour := hour
	if hour >= 12 {
		period = "PM"
	}
	displayHour %= 12
	if displayHour == 0 {
		displayHour = 12
	}
	return fmt.Sprintf("%d:%02d %s", displayHour, minute, period)
}

func automationOrdinalDescription(day int) string {
	if day%100 >= 11 && day%100 <= 13 {
		return fmt.Sprintf("%dth", day)
	}
	switch day % 10 {
	case 1:
		return fmt.Sprintf("%dst", day)
	case 2:
		return fmt.Sprintf("%dnd", day)
	case 3:
		return fmt.Sprintf("%drd", day)
	default:
		return fmt.Sprintf("%dth", day)
	}
}

func automationFullWeekday(day time.Weekday) string {
	switch day {
	case time.Monday:
		return "Monday"
	case time.Tuesday:
		return "Tuesday"
	case time.Wednesday:
		return "Wednesday"
	case time.Thursday:
		return "Thursday"
	case time.Friday:
		return "Friday"
	case time.Saturday:
		return "Saturday"
	default:
		return "Sunday"
	}
}

func automationShortWeekday(day time.Weekday) string {
	full := automationFullWeekday(day)
	if full == "Tuesday" || full == "Thursday" {
		return full[:3]
	}
	return full[:3]
}

func automationSortedSimpleWeekdays(rule *automationRecurrence) []time.Weekday {
	weekdays := automationPlainWeekdayRules(rule)
	sort.Slice(weekdays, func(i, j int) bool {
		// time.Monday is already 1 and time.Sunday 0; order Sunday last.
		ai, aj := int(weekdays[i]), int(weekdays[j])
		if ai == 0 {
			ai = 7
		}
		if aj == 0 {
			aj = 7
		}
		return ai < aj
	})
	return weekdays
}

func automationSameWeekdaySet(days []time.Weekday, wanted ...time.Weekday) bool {
	if len(days) != len(wanted) {
		return false
	}
	seen := map[time.Weekday]bool{}
	for _, day := range days {
		seen[day] = true
	}
	for _, day := range wanted {
		if !seen[day] {
			return false
		}
	}
	return true
}

func automationMonthName(month time.Month) string {
	names := []string{"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}
	if month < time.January || month > time.December {
		return ""
	}
	return names[int(month)-1]
}

// automationDescribeSchedule mirrors the English upstream cloud description
// for the picker-generated shapes. Rules outside those shapes deliberately
// collapse to "Custom" rather than presenting a misleading simplification.
func automationDescribeSchedule(rrule string) string {
	parsed, err := parseAutomationRRule(rrule)
	if err != nil || parsed.count > 0 || parsed.until != nil || len(parsed.bySetPos) > 0 || len(parsed.byYearDay) > 0 || len(parsed.byWeekNo) > 0 {
		return "Custom"
	}
	interval := parsed.interval
	hour, singleHour := automationSingleInt(parsed.byHours)
	minute := 0
	if len(parsed.byMinutes) == 1 {
		minute = parsed.byMinutes[0]
	} else if len(parsed.byMinutes) > 1 {
		return "Custom"
	}
	if len(parsed.byHours) > 1 || len(parsed.bySeconds) > 1 || len(parsed.byMonth) > 1 || len(parsed.byMonthDay) > 1 {
		return "Custom"
	}
	hasTime := singleHour
	timeText := ""
	if hasTime {
		timeText = automationTimeDescription(hour, minute)
	}

	switch parsed.freq {
	case "MINUTELY":
		if len(parsed.byHours) > 0 || len(parsed.byMinutes) > 0 || len(parsed.bySeconds) > 0 || len(parsed.byWeekdays) > 0 || len(parsed.byMonthDay) > 0 || len(parsed.byMonth) > 0 {
			return "Custom"
		}
		if interval == 1 {
			return "Every minute"
		}
		return fmt.Sprintf("Every %d minutes", interval)
	case "HOURLY":
		if len(parsed.byHours) > 0 || len(parsed.byMinutes) > 0 || len(parsed.bySeconds) > 0 || len(parsed.byWeekdays) > 0 || len(parsed.byMonthDay) > 0 || len(parsed.byMonth) > 0 {
			return "Custom"
		}
		if interval == 1 {
			return "Hourly"
		}
		return fmt.Sprintf("Every %d hours", interval)
	case "DAILY":
		if len(parsed.byWeekdays) > 0 || len(parsed.byMonthDay) > 0 || len(parsed.byMonth) > 0 {
			return "Custom"
		}
		if interval == 1 {
			if hasTime {
				return "Daily at " + timeText
			}
			return "Daily"
		}
		if hasTime {
			return fmt.Sprintf("Every %d days at %s", interval, timeText)
		}
		return fmt.Sprintf("Every %d days", interval)
	case "WEEKLY":
		if len(parsed.byMonthDay) > 0 || len(parsed.byMonth) > 0 {
			return "Custom"
		}
		days := automationSortedSimpleWeekdays(parsed)
		if len(parsed.byWeekdays) != len(days) {
			return "Custom" // ordinal BYDAY is not one of the picker sentences
		}
		if interval != 1 {
			if len(days) == 1 {
				day := automationFullWeekday(days[0])
				if hasTime {
					return fmt.Sprintf("Every %d weeks on %s at %s", interval, day, timeText)
				}
				return fmt.Sprintf("Every %d weeks on %s", interval, day)
			}
			return "Custom"
		}
		if len(days) == 0 {
			if hasTime {
				return "Weekly at " + timeText
			}
			return "Weekly"
		}
		if automationSameWeekdaySet(days, time.Monday, time.Tuesday, time.Wednesday, time.Thursday, time.Friday) {
			if hasTime {
				return "Weekdays at " + timeText
			}
			return "Weekdays"
		}
		if automationSameWeekdaySet(days, time.Saturday, time.Sunday) {
			if hasTime {
				return "Weekends at " + timeText
			}
			return "Weekends"
		}
		if len(days) == 1 {
			day := automationFullWeekday(days[0])
			if hasTime {
				return "Every " + day + " at " + timeText
			}
			return "Every " + day
		}
		short := make([]string, 0, len(days))
		for _, day := range days {
			short = append(short, automationShortWeekday(day))
		}
		list := strings.Join(short, ", ")
		if hasTime {
			return list + " at " + timeText
		}
		return list
	case "MONTHLY":
		if interval != 1 || len(parsed.byWeekdays) > 1 || len(parsed.byMonth) > 0 {
			return "Custom"
		}
		if len(parsed.byWeekdays) == 1 {
			weekday := parsed.byWeekdays[0]
			if weekday.ordinal != 0 {
				return "Custom"
			}
			day := automationFullWeekday(weekday.weekday)
			if hasTime {
				return "Monthly on " + day + " at " + timeText
			}
			return "Monthly on " + day
		}
		if len(parsed.byMonthDay) == 1 {
			day := parsed.byMonthDay[0]
			if day == -1 {
				if hasTime {
					return "Last day of each month at " + timeText
				}
				return "Last day of each month"
			}
			if day >= 1 && day <= 31 {
				ordinal := automationOrdinalDescription(day)
				if hasTime {
					return "Monthly on the " + ordinal + " at " + timeText
				}
				return "Monthly on the " + ordinal
			}
		}
		if len(parsed.byMonthDay) == 0 {
			if hasTime {
				return "Monthly at " + timeText
			}
			return "Monthly"
		}
		return "Custom"
	case "YEARLY":
		if interval != 1 || len(parsed.byWeekdays) > 0 || len(parsed.byMonth) > 1 || len(parsed.byMonthDay) > 1 {
			return "Custom"
		}
		if len(parsed.byMonth) == 1 && len(parsed.byMonthDay) == 1 && parsed.byMonthDay[0] > 0 {
			date := fmt.Sprintf("%s %d", automationMonthName(time.Month(parsed.byMonth[0])), parsed.byMonthDay[0])
			if hasTime {
				return "Annually on " + date + " at " + timeText
			}
			return "Annually on " + date
		}
		if len(parsed.byMonth) == 0 && len(parsed.byMonthDay) == 0 {
			if hasTime {
				return "Annually at " + timeText
			}
			return "Annually"
		}
		return "Custom"
	default:
		return "Custom"
	}
}
