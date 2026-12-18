package api

import (
	"regexp"
	"strings"

	"github.com/dukaandesk/api/internal/flags"
)

var pathParam = regexp.MustCompile(`\{([a-zA-Z_]+)\}`)

// OpenAPI builds the OpenAPI 3.1 document from the route registry, so the
// contract the web, desktop and mobile apps use always matches the server.
func (s *Server) OpenAPI() map[string]any {
	paths := map[string]any{}
	tags := map[string]bool{}
	for _, ri := range s.registry {
		p := "/api" + ri.Path
		item, _ := paths[p].(map[string]any)
		if item == nil {
			item = map[string]any{}
			paths[p] = item
		}
		tag := "platform"
		if ri.Feature != "" {
			tag = ri.Feature
		} else if strings.HasPrefix(ri.Path, "/admin") {
			tag = "super_admin"
		} else if strings.HasPrefix(ri.Path, "/public") {
			tag = "public"
		} else if strings.HasPrefix(ri.Path, "/auth") {
			tag = "auth"
		}
		tags[tag] = true
		op := map[string]any{
			"summary":     ri.Summary,
			"operationId": opID(ri.Method, ri.Path),
			"tags":        []string{tag},
			"responses": map[string]any{
				"200": map[string]any{"description": "OK", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{}}}},
				"400": map[string]any{"$ref": "#/components/responses/Error"},
			},
		}
		if ri.Method == "POST" {
			op["responses"].(map[string]any)["201"] = map[string]any{"description": "Created"}
		}
		params := []any{}
		for _, m := range pathParam.FindAllStringSubmatch(ri.Path, -1) {
			params = append(params, map[string]any{"name": m[1], "in": "path", "required": true, "schema": map[string]any{"type": "string"}})
		}
		if len(params) > 0 {
			op["parameters"] = params
		}
		switch ri.Auth {
		case "public":
			op["security"] = []any{}
		case "superadmin":
			op["x-super-admin"] = true
		}
		if ri.Feature != "" {
			op["x-feature-flag"] = ri.Feature
			op["responses"].(map[string]any)["403"] = map[string]any{"description": "The business doesn't have this module switched on (code feature_off), or the user's role can't do this"}
		}
		if ri.Action != "" {
			op["x-permission"] = ri.Action
		}
		if ri.Method == "POST" || ri.Method == "PUT" || ri.Method == "PATCH" {
			rb := map[string]any{"content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object"}}}}
			if ri.Body != nil {
				rb["content"].(map[string]any)["application/json"].(map[string]any)["example"] = ri.Body
			}
			op["requestBody"] = rb
		}
		item[strings.ToLower(ri.Method)] = op
	}
	tagList := []any{}
	for _, f := range flags.All() {
		if tags[f.Key] {
			tagList = append(tagList, map[string]any{"name": f.Key, "description": f.Name + ": " + f.Description})
		}
	}
	for _, t := range []string{"auth", "platform", "public", "super_admin"} {
		if tags[t] {
			tagList = append(tagList, map[string]any{"name": t})
		}
	}
	return map[string]any{
		"openapi": "3.1.0",
		"info": map[string]any{
			"title":       "DukaanDesk API",
			"version":     "1.0.0",
			"description": "Mini CRM for Indian small businesses. Every business route belongs to a module (x-feature-flag); if the business doesn't have that module on, the route answers 403 with code feature_off. Money is in paise.",
		},
		"servers": []any{map[string]any{"url": "http://localhost:8080"}},
		"tags":    tagList,
		"paths":   paths,
		"components": map[string]any{
			"securitySchemes": map[string]any{"bearer": map[string]any{"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}},
			"responses": map[string]any{"Error": map[string]any{"description": "Error", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{
				"type": "object", "properties": map[string]any{"error": map[string]any{"type": "object", "properties": map[string]any{
					"code": map[string]any{"type": "string"}, "message": map[string]any{"type": "string"}}}}}}}}},
		},
		"security": []any{map[string]any{"bearer": []any{}}},
	}
}

func opID(method, path string) string {
	parts := strings.FieldsFunc(path, func(r rune) bool { return r == '/' || r == '-' || r == '{' || r == '}' || r == '.' || r == '_' })
	out := strings.ToLower(method)
	for _, p := range parts {
		if p == "" {
			continue
		}
		out += strings.ToUpper(p[:1]) + p[1:]
	}
	return out
}

// resExample makes a request-body example for a generic resource from its columns.
func resExample(res *Resource) map[string]any {
	out := map[string]any{}
	for _, c := range res.Cols {
		if c.ReadOnly {
			continue
		}
		var v any
		switch c.Kind {
		case "bigint", "int":
			v = 0
		case "numeric":
			v = 0.0
		case "bool":
			v = true
		case "json":
			v = map[string]any{}
		case "textarr", "uuidarr":
			v = []string{}
		case "date":
			v = "2026-12-31"
		case "ts":
			v = "2026-12-31T10:00:00+05:30"
		case "uuid":
			v = "00000000-0000-0000-0000-000000000000"
		default:
			v = ""
			if len(c.Enum) > 0 {
				v = c.Enum[0]
			}
		}
		out[c.Name] = v
	}
	return out
}
