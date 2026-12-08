package control

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"time"
)

type SuperJSONUndefined struct{}

var timeType = reflect.TypeOf(time.Time{})
var undefinedType = reflect.TypeOf(SuperJSONUndefined{})

func serializeSuperJSON(value any) (any, map[string][]string) {
	meta := make(map[string][]string)
	converted := serializeValue(reflect.ValueOf(value), nil, meta)
	return converted, meta
}

func serializeValue(v reflect.Value, path []string, meta map[string][]string) any {
	if !v.IsValid() {
		return nil
	}
	if v.Type() == undefinedType {
		setSuperJSONMeta(meta, path, "undefined")
		return nil
	}
	if v.Type() == timeType {
		setSuperJSONMeta(meta, path, "Date")
		return v.Interface().(time.Time).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	for v.Kind() == reflect.Interface || v.Kind() == reflect.Pointer {
		if v.IsNil() {
			return nil
		}
		v = v.Elem()
		if v.Type() == timeType {
			setSuperJSONMeta(meta, path, "Date")
			return v.Interface().(time.Time).UTC().Format("2006-01-02T15:04:05.000Z")
		}
		if v.Type() == undefinedType {
			setSuperJSONMeta(meta, path, "undefined")
			return nil
		}
	}
	switch v.Kind() {
	case reflect.Struct:
		out := make(map[string]any)
		t := v.Type()
		for i := 0; i < v.NumField(); i++ {
			field := t.Field(i)
			if field.PkgPath != "" {
				continue
			}
			name, omitEmpty, skip := jsonFieldName(field)
			if skip {
				continue
			}
			fv := v.Field(i)
			if omitEmpty && fv.IsZero() {
				continue
			}
			out[name] = serializeValue(fv, appendPath(path, name), meta)
		}
		return out
	case reflect.Map:
		if v.IsNil() {
			return nil
		}
		out := make(map[string]any)
		for _, key := range v.MapKeys() {
			name := fmt.Sprint(key.Interface())
			out[name] = serializeValue(v.MapIndex(key), appendPath(path, name), meta)
		}
		return out
	case reflect.Slice, reflect.Array:
		if v.Kind() == reflect.Slice && v.IsNil() {
			return nil
		}
		out := make([]any, v.Len())
		for i := 0; i < v.Len(); i++ {
			out[i] = serializeValue(v.Index(i), appendPath(path, fmt.Sprint(i)), meta)
		}
		return out
	case reflect.String:
		return v.String()
	case reflect.Bool:
		return v.Bool()
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return v.Int()
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return v.Uint()
	case reflect.Float32, reflect.Float64:
		return v.Float()
	default:
		if v.CanInterface() {
			return v.Interface()
		}
		return nil
	}
}

func jsonFieldName(field reflect.StructField) (string, bool, bool) {
	tag := field.Tag.Get("json")
	if tag == "-" {
		return "", false, true
	}
	parts := strings.Split(tag, ",")
	name := parts[0]
	if name == "" {
		name = field.Name
	}
	omitEmpty := false
	for _, part := range parts[1:] {
		if part == "omitempty" {
			omitEmpty = true
		}
	}
	return name, omitEmpty, false
}

func appendPath(path []string, key string) []string {
	out := make([]string, len(path)+1)
	copy(out, path)
	out[len(path)] = key
	return out
}

func pathKey(path []string) string {
	return strings.Join(path, ".")
}

func setSuperJSONMeta(meta map[string][]string, path []string, kind string) {
	if len(path) == 0 {
		return
	}
	meta[pathKey(path)] = []string{kind}
}

func superJSONData(value any) map[string]any {
	jsonValue, meta := serializeSuperJSON(value)
	out := map[string]any{"json": jsonValue}
	if len(meta) > 0 {
		out["meta"] = map[string]any{"values": meta, "v": 1}
	}
	return out
}

func marshalSuperJSONLine(jsonValue any, meta map[string][]string) ([]byte, error) {
	line := map[string]any{"json": jsonValue}
	if len(meta) > 0 {
		line["meta"] = map[string]any{"values": meta, "v": 1}
	}
	return json.Marshal(line)
}
