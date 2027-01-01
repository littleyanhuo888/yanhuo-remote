package control

import (
	"testing"
	"time"
)

func TestAutomationNextOccurrenceDailyAndWeekly(t *testing.T) {
	dtstart := time.Date(2026, 1, 5, 9, 30, 0, 0, time.UTC) // Monday
	after := time.Date(2026, 1, 5, 9, 30, 0, 0, time.UTC)
	next, err := automationNextOccurrenceAfter("FREQ=DAILY;INTERVAL=1", dtstart, "UTC", after)
	if err != nil {
		t.Fatal(err)
	}
	if next == nil || !next.Equal(time.Date(2026, 1, 6, 9, 30, 0, 0, time.UTC)) {
		t.Fatalf("daily next=%v", next)
	}

	next, err = automationNextOccurrenceAfter("FREQ=WEEKLY;BYDAY=MO,WE", dtstart, "UTC", after)
	if err != nil {
		t.Fatal(err)
	}
	if next == nil || !next.Equal(time.Date(2026, 1, 7, 9, 30, 0, 0, time.UTC)) {
		t.Fatalf("weekly next=%v", next)
	}
}

func TestAutomationNextOccurrenceHonorsCountAndTimezone(t *testing.T) {
	dtstart := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	after := time.Date(2026, 1, 1, 10, 0, 0, 0, time.UTC)
	next, err := automationNextOccurrenceAfter("FREQ=DAILY;COUNT=1", dtstart, "UTC", after)
	if err != nil {
		t.Fatal(err)
	}
	if next != nil {
		t.Fatalf("finite next=%v", next)
	}
	if _, err := automationNextOccurrenceAfter("FREQ=DAILY", dtstart, "Not/AZone", after); err == nil {
		t.Fatal("invalid timezone accepted")
	}
	if _, err := automationNextOccurrenceAfter("FREQ=DAILY;BOGUS=1", dtstart, "UTC", after); err == nil {
		t.Fatal("unknown parameter accepted")
	}
}

func TestAutomationNextOccurrencesPreview(t *testing.T) {
	dtstart := time.Date(2026, 1, 1, 9, 0, 0, 0, time.UTC)
	after := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	occurrences, err := automationNextOccurrences("FREQ=DAILY", dtstart, "UTC", 3, after)
	if err != nil {
		t.Fatal(err)
	}
	if len(occurrences) != 3 || !occurrences[0].Equal(dtstart) || !occurrences[2].Equal(dtstart.AddDate(0, 0, 2)) {
		t.Fatalf("occurrences=%v", occurrences)
	}
}

func TestAutomationRecurrenceKeepsWallClockAcrossDST(t *testing.T) {
	dtstart := time.Date(2026, 3, 6, 20, 0, 0, 0, time.UTC)
	after := time.Date(2026, 3, 7, 0, 0, 0, 0, time.UTC)
	occurrences, err := automationNextOccurrences("FREQ=DAILY;BYHOUR=6;BYMINUTE=0", dtstart, "America/Los_Angeles", 3, after)
	if err != nil {
		t.Fatal(err)
	}
	want := []time.Time{
		time.Date(2026, 3, 7, 14, 0, 0, 0, time.UTC),
		time.Date(2026, 3, 8, 13, 0, 0, 0, time.UTC),
		time.Date(2026, 3, 9, 13, 0, 0, 0, time.UTC),
	}
	if len(occurrences) != len(want) {
		t.Fatalf("occurrences=%v", occurrences)
	}
	for i := range want {
		if !occurrences[i].Equal(want[i]) {
			t.Fatalf("occurrence %d=%v want %v (all=%v)", i, occurrences[i], want[i], occurrences)
		}
	}
}

func TestAutomationRecurrenceSortsByHourAndMinuteLists(t *testing.T) {
	dtstart := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	after := time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC)
	occurrences, err := automationNextOccurrences("FREQ=DAILY;BYHOUR=9;BYMINUTE=45,15", dtstart, "UTC", 3, after)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"2026-11-02T09:15:00Z",
		"2026-11-02T09:45:00Z",
		"2026-11-03T09:15:00Z",
	}
	if len(occurrences) != len(want) {
		t.Fatalf("occurrences=%v", occurrences)
	}
	for i := range want {
		if occurrences[i].Format(time.RFC3339) != want[i] {
			t.Fatalf("occurrences=%v", occurrences)
		}
	}
}

func TestAutomationRecurrenceFallBackKeepsSingleOvernightSlots(t *testing.T) {
	dtstart := time.Date(2026, 10, 20, 15, 0, 0, 0, time.UTC)
	after := time.Date(2026, 11, 1, 3, 30, 0, 0, time.UTC)
	occurrences, err := automationNextOccurrences("FREQ=DAILY;BYHOUR=20,21,22,23,0,1,2,3,4,5,6;BYMINUTE=0", dtstart, "America/New_York", 8, after)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"2026-11-01T04:00:00Z",
		"2026-11-01T05:00:00Z",
		"2026-11-01T07:00:00Z",
		"2026-11-01T08:00:00Z",
		"2026-11-01T09:00:00Z",
		"2026-11-01T10:00:00Z",
		"2026-11-01T11:00:00Z",
		"2026-11-02T01:00:00Z",
	}
	if len(occurrences) != len(want) {
		t.Fatalf("occurrences=%v", occurrences)
	}
	for i := range want {
		if occurrences[i].Format(time.RFC3339) != want[i] {
			t.Fatalf("occurrence %d=%s want %s (all=%v)", i, occurrences[i].Format(time.RFC3339), want[i], occurrences)
		}
	}
}

func TestAutomationDescribeScheduleMatchesUpstreamEnglishShapes(t *testing.T) {
	cases := map[string]string{
		"FREQ=MINUTELY":                  "Every minute",
		"FREQ=MINUTELY;INTERVAL=15":      "Every 15 minutes",
		"FREQ=HOURLY":                    "Hourly",
		"FREQ=HOURLY;INTERVAL=2":         "Every 2 hours",
		"FREQ=DAILY;BYHOUR=9;BYMINUTE=0": "Daily at 9:00 AM",
		"FREQ=DAILY":                     "Daily",
		"FREQ=DAILY;INTERVAL=3;BYHOUR=8": "Every 3 days at 8:00 AM",
		"FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0": "Weekdays at 9:00 AM",
		"FREQ=WEEKLY;BYDAY=FR,TH,WE,TU,MO":                     "Weekdays",
		"FREQ=WEEKLY;BYDAY=SA,SU":                              "Weekends",
		"FREQ=WEEKLY;BYDAY=MO;BYHOUR=10;BYMINUTE=0":            "Every Monday at 10:00 AM",
		"FREQ=WEEKLY;BYDAY=FR,MO,WE":                           "Mon, Wed, Fri",
		"FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9":             "Every 2 weeks on Monday at 9:00 AM",
		"FREQ=MONTHLY;BYMONTHDAY=1":                            "Monthly on the 1st",
		"FREQ=MONTHLY;BYMONTHDAY=11":                           "Monthly on the 11th",
		"FREQ=MONTHLY;BYMONTHDAY=22":                           "Monthly on the 22nd",
		"FREQ=MONTHLY;BYMONTHDAY=23":                           "Monthly on the 23rd",
		"FREQ=MONTHLY;BYMONTHDAY=-1":                           "Last day of each month",
		"FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1":                   "Annually on January 1",
		"FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1":                     "Custom",
		"FREQ=DAILY;COUNT=5":                                   "Custom",
		"FREQ=DAILY;UNTIL=20260101T000000Z":                    "Custom",
		"FREQ=DAILY;BYHOUR=20,21;BYMINUTE=0":                   "Custom",
	}
	for rrule, want := range cases {
		if got := automationDescribeSchedule(rrule); got != want {
			t.Errorf("%s: got %q want %q", rrule, got, want)
		}
	}
}
