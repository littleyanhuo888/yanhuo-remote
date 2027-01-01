package hostguard

import (
	"fmt"
	"strings"
	"unicode/utf16"
)

// TaskSpec describes the Windows Task Scheduler entry for hostd guard.
type TaskSpec struct {
	TaskName    string
	HostdExe    string
	HomeDir     string
	ConhostPath string
	UserID      string
}

func quoteWindowsArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\n\v\"") {
		return arg
	}
	var b strings.Builder
	b.WriteByte('"')
	backslashes := 0
	for i := 0; i < len(arg); i++ {
		c := arg[i]
		if c == '\\' {
			backslashes++
			continue
		}
		if c == '"' {
			b.WriteString(strings.Repeat(`\`, backslashes*2+1))
			b.WriteByte('"')
			backslashes = 0
			continue
		}
		if backslashes > 0 {
			b.WriteString(strings.Repeat(`\`, backslashes))
			backslashes = 0
		}
		b.WriteByte(c)
	}
	if backslashes > 0 {
		b.WriteString(strings.Repeat(`\`, backslashes*2))
	}
	b.WriteByte('"')
	return b.String()
}

func escapeXMLText(value string) string {
	r := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	)
	return r.Replace(value)
}

// RenderTaskXML renders a Task Scheduler 1.2 XML definition (without XML declaration;
// write using EncodeUTF16LEBOM so schtasks parses non-ASCII paths cleanly).
func RenderTaskXML(spec TaskSpec) string {
	conhost := spec.ConhostPath
	if conhost == "" {
		conhost = `C:\Windows\System32\conhost.exe`
	}
	homeDir := spec.HomeDir
	if homeDir == "" {
		homeDir = DefaultHomeDir()
	}
	args := []string{spec.HostdExe, "guard", "run", "--home", homeDir}
	if spec.TaskName != "" && spec.TaskName != DefaultTaskName {
		args = append(args, "--task-name", spec.TaskName)
	}
	quoted := make([]string, len(args))
	for i, a := range args {
		quoted[i] = quoteWindowsArg(a)
	}
	launcherArgs := strings.Join(quoted, " ")
	workDir := homeDir
	if workDir == "" {
		workDir = `C:\`
	}
	lines := []string{
		`<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
		`  <RegistrationInfo>`,
		`    <Description>Yanhuo Remote host-service guard</Description>`,
		`  </RegistrationInfo>`,
		`  <Triggers>`,
		`    <LogonTrigger>`,
		`      <UserId>` + escapeXMLText(spec.UserID) + `</UserId>`,
		`    </LogonTrigger>`,
		`    <TimeTrigger>`,
		`      <StartBoundary>2000-01-01T00:00:00</StartBoundary>`,
		`      <Repetition>`,
		`        <Interval>PT1M</Interval>`,
		`      </Repetition>`,
		`    </TimeTrigger>`,
		`  </Triggers>`,
		`  <Principals>`,
		`    <Principal id="Author">`,
		`      <UserId>` + escapeXMLText(spec.UserID) + `</UserId>`,
		`      <LogonType>InteractiveToken</LogonType>`,
		`      <RunLevel>LeastPrivilege</RunLevel>`,
		`    </Principal>`,
		`  </Principals>`,
		`  <Settings>`,
		`    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
		`    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
		`    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
		`    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
		`    <Priority>5</Priority>`,
		`  </Settings>`,
		`  <Actions Context="Author">`,
		`    <Exec>`,
		`      <Command>` + escapeXMLText(conhost) + `</Command>`,
		`      <Arguments>--headless ` + escapeXMLText(launcherArgs) + `</Arguments>`,
		`      <WorkingDirectory>` + escapeXMLText(workDir) + `</WorkingDirectory>`,
		`    </Exec>`,
		`  </Actions>`,
		`</Task>`,
		``,
	}
	return strings.Join(lines, "\n")
}

// EncodeUTF16LEBOM encodes s as UTF-16LE with a leading BOM for schtasks /XML.
func EncodeUTF16LEBOM(s string) []byte {
	words := utf16.Encode([]rune(s))
	out := make([]byte, 2+len(words)*2)
	out[0] = 0xFF
	out[1] = 0xFE
	for i, w := range words {
		out[2+2*i] = byte(w)
		out[2+2*i+1] = byte(w >> 8)
	}
	return out
}

// TaskStatus reports scheduled task installation and live guard status.
type TaskStatus struct {
	TaskName  string         `json:"taskName"`
	Installed bool           `json:"installed"`
	HostDir   string         `json:"hostDir"`
	HostdExe  string         `json:"hostdExe"`
	HomeDir   string         `json:"homeDir"`
	TaskInfo  string         `json:"taskInfo,omitempty"`
	Guard     *GuardInfo     `json:"guard,omitempty"`
	Snapshot  *GuardSnapshot `json:"snapshot,omitempty"`
}

func validateTaskOptions(taskName, hostDir, homeDir string) (string, string, string, error) {
	if strings.TrimSpace(taskName) == "" {
		taskName = DefaultTaskName
	}
	if strings.TrimSpace(hostDir) == "" {
		hostDir = DefaultHostDir()
	}
	if strings.TrimSpace(homeDir) == "" {
		homeDir = DefaultHomeDir()
	}
	if strings.ContainsAny(taskName, "\r\n\x00") {
		return "", "", "", fmt.Errorf("invalid task name")
	}
	return taskName, hostDir, homeDir, nil
}
