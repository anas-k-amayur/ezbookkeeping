package cmd

import (
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	"github.com/gin-gonic/gin"

	"github.com/mayswind/ezbookkeeping/pkg/api"
	"github.com/mayswind/ezbookkeeping/pkg/core"
	"github.com/mayswind/ezbookkeeping/pkg/datastore"
	"github.com/mayswind/ezbookkeeping/pkg/exchangerates"
	"github.com/mayswind/ezbookkeeping/pkg/log"
	"github.com/mayswind/ezbookkeeping/pkg/models"
	"github.com/mayswind/ezbookkeeping/pkg/services"
	"github.com/mayswind/ezbookkeeping/pkg/settings"
	"github.com/mayswind/ezbookkeeping/pkg/uuid"
)

type ledgerTable struct {
	Columns []string `json:"columns"`
	Rows    [][]any  `json:"rows"`
}

type ledgerOperation struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    []byte            `json:"bodyBase64"`
}

type ledgerResult struct {
	Status      int    `json:"status"`
	Body        []byte `json:"bodyBase64"`
	ContentType string `json:"contentType"`
	Disposition string `json:"disposition"`
}

type ledgerRequest struct {
	Tables    map[string]ledgerTable `json:"tables"`
	Operation *ledgerOperation       `json:"operation"`
}

type ledgerResponse struct {
	Tables map[string]ledgerTable `json:"tables,omitempty"`
	Result *ledgerResult          `json:"result,omitempty"`
	Error  string                 `json:"error,omitempty"`
}

var ledgerMutex sync.Mutex

var ledgerConfig = &settings.Config{
	LogLevel:                   settings.LOGLEVEL_ERROR,
	EnableDataImport:           true,
	EnableDataExport:           true,
	MaxImportFileSize:          10 * 1024 * 1024,
	EnableScheduledTransaction: true,
	ExchangeRatesDataSource:    settings.UserCustomExchangeRatesDataSource,
	UseLocalLedgerProjection:   true,
}

var ledgerInit = sync.OnceValue(func() error {
	gin.SetMode(gin.ReleaseMode)
	time.Local = time.UTC
	core.Version = "2.2.0"
	core.CommitHash = "056a1ea2e72a1586bfa11b4cb0e196c7296587de"
	settings.SetCurrentConfig(ledgerConfig)
	registerWebValidators()
	if err := log.SetLoggerConfiguration(ledgerConfig, true); err != nil {
		return err
	}
	return exchangerates.InitializeExchangeRatesDataSource(ledgerConfig)
})

var privateLedgerTables = map[string]bool{
	"token_record":             true,
	"two_factor":               true,
	"two_factor_recovery_code": true,
	"user_external_auth":       true,
	"transaction_picture_info": true,
	"user_custom_icon":         true,
}

const schedulePath = "/api/v1/internal/ledger/schedule.json"

// ExecuteLedger handles one invocation entirely in memory. No network listener or
// disk database is involved. The app commits returned tables through Apps Script.
func ExecuteLedger(input []byte) (output []byte) {
	ledgerMutex.Lock()
	defer ledgerMutex.Unlock()
	const failure = `{"error":"The local ledger could not process the request. Refresh the ledger and try again."}`
	defer func() {
		if recover() != nil {
			output = []byte(failure)
		}
	}()

	var request ledgerRequest
	decoder := json.NewDecoder(bytes.NewReader(input))
	decoder.UseNumber()
	if err := decoder.Decode(&request); err != nil {
		return []byte(`{"error":"The local ledger received an invalid request."}`)
	}

	response, err := executeLedger(&request)
	if err != nil {
		return []byte(failure)
	}
	output, err = json.Marshal(response)
	if err != nil {
		return []byte(failure)
	}
	return output
}

func executeLedger(request *ledgerRequest) (*ledgerResponse, error) {
	if err := ledgerInit(); err != nil {
		return nil, err
	}

	db, closeDB, err := datastore.OpenLedgerProjection()
	if err != nil {
		return nil, err
	}
	defer closeDB()

	ctx := core.NewNullContext()
	if err := updateAllDatabaseTablesStructure(nil); err != nil {
		return nil, fmt.Errorf("prepare schema: %w", err)
	}
	if _, err := db.Exec("CREATE TABLE schedule_checkpoint (slot INTEGER NOT NULL)"); err != nil {
		return nil, err
	}
	schema, err := ledgerSchema(db)
	if err != nil {
		return nil, err
	}

	uuid.SetLedgerUuidGenerator(newLedgerIDs(request.Tables))
	var uid int64
	if len(request.Tables) == 0 {
		user := &models.User{
			Username: "ledger", Email: "ledger@example.invalid", Nickname: "Ledger",
			DefaultCurrency: "INR", TransactionEditScope: models.TRANSACTION_EDIT_SCOPE_ALL,
			FeatureRestriction: core.FromUserFeatureRestrictionTypes(
				core.USER_FEATURE_RESTRICTION_TYPE_UPDATE_PASSWORD,
				core.USER_FEATURE_RESTRICTION_TYPE_UPDATE_EMAIL,
				core.USER_FEATURE_RESTRICTION_TYPE_UPDATE_AVATAR),
		}
		if err := services.Users.CreateUser(ctx, user, true); err != nil {
			return nil, err
		}
		uid = user.Uid
	} else {
		if err := restoreLedger(db, schema, request.Tables); err != nil {
			return nil, err
		}
		if err := db.QueryRow(`SELECT uid FROM "user" WHERE NOT deleted`).Scan(&uid); err != nil || uid < 1 {
			return nil, errors.New("missing ledger profile")
		}
	}

	response := &ledgerResponse{}
	operation := request.Operation
	if operation == nil {
		response.Tables, err = snapshotLedger(db, schema)
		return response, err
	}

	if operation.Method == http.MethodPost && operation.Path == schedulePath {
		now := time.Now().Unix()
		if header := operation.Headers["X-Ledger-Server-Time"]; header != "" {
			value, err := strconv.ParseInt(header, 10, 64)
			if err != nil || value <= 0 || value > 253402300799 {
				return nil, errors.New("invalid scheduler time")
			}
			now = value
		}
		changed, err := runLedgerSchedules(db, ctx, now)
		if err != nil {
			return nil, err
		}
		if changed {
			response.Tables, err = snapshotLedger(db, schema)
		}
		return response, err
	}
	result, err := dispatchLedgerOperation(operation, uid)
	if err != nil {
		return nil, err
	}
	response.Result = result
	if operation.Method == http.MethodPost && shouldSnapshot(operation.Path, result.Status) {
		response.Tables, err = snapshotLedger(db, schema)
	}
	return response, err
}

func dispatchLedgerOperation(operation *ledgerOperation, uid int64) (*ledgerResult, error) {
	target, err := url.ParseRequestURI(operation.Path)
	if err != nil || target.IsAbs() || !strings.HasPrefix(target.Path, "/api/v1/") ||
		(operation.Method != http.MethodGet && operation.Method != http.MethodPost) {
		return nil, errors.New("invalid operation")
	}
	router := gin.New()
	router.NoRoute(bindApi(api.Default.ApiNotFound, ledgerConfig))
	routes := router.Group("/api/v1", func(c *gin.Context) {
		ctx := core.WrapWebContext(c, nil)
		ctx.SetTokenClaims(&core.UserTokenClaims{Uid: uid, Type: core.USER_TOKEN_TYPE_NORMAL})
		c.Next()
	})
	registerLedgerRoutes(routes, ledgerConfig)

	request := httptest.NewRequest(operation.Method, operation.Path, bytes.NewReader(operation.Body))
	for _, name := range []string{"Accept-Language", "Content-Type", "X-Timezone-Offset", "X-Timezone-Name"} {
		for key, value := range operation.Headers {
			if strings.EqualFold(name, key) {
				request.Header.Set(name, value)
				break
			}
		}
	}
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	return &ledgerResult{
		Status: recorder.Code, Body: recorder.Body.Bytes(),
		ContentType: recorder.Header().Get("Content-Type"),
		Disposition: recorder.Header().Get("Content-Disposition"),
	}, nil
}

func shouldSnapshot(path string, status int) bool {
	path, _, _ = strings.Cut(path, "?")
	switch path {
	case "/api/v1/transactions/parse_custom_file.json", "/api/v1/transactions/parse_import.json":
		return false
	}
	// A rejected import rolls back the entire staged projection.
	return status >= 200 && status < 300
}

func sqlIdentifier(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }

func ledgerSchema(db *sql.DB) (map[string][]string, error) {
	rows, err := db.Query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	schema := make(map[string][]string)
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		if privateLedgerTables[name] {
			continue
		}
		result, err := db.Query("SELECT * FROM " + sqlIdentifier(name) + " LIMIT 0")
		if err != nil {
			return nil, err
		}
		schema[name], err = result.Columns()
		result.Close()
		if err != nil {
			return nil, err
		}
	}
	return schema, rows.Err()
}

func restoreLedger(db *sql.DB, schema map[string][]string, tables map[string]ledgerTable) error {
	if len(tables) != len(schema) {
		return errors.New("spreadsheet schema differs from the ledger schema")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	for name, columns := range schema {
		table, found := tables[name]
		if !found || !slices.Equal(columns, table.Columns) {
			return fmt.Errorf("invalid columns for %s", name)
		}
		if len(table.Rows) == 0 {
			continue
		}
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(columns)), ",")
		stmt, err := tx.Prepare("INSERT INTO " + sqlIdentifier(name) + " VALUES (" + placeholders + ")")
		if err != nil {
			return err
		}
		for _, row := range table.Rows {
			if _, err := stmt.Exec(row...); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}
	return tx.Commit()
}

func snapshotLedger(db *sql.DB, schema map[string][]string) (map[string]ledgerTable, error) {
	tables := make(map[string]ledgerTable, len(schema))
	for name, columns := range schema {
		rows, err := snapshotLedgerRows(db, name, len(columns))
		if err != nil {
			return nil, err
		}
		tables[name] = ledgerTable{Columns: columns, Rows: rows}
	}
	return tables, nil
}

func snapshotLedgerRows(db *sql.DB, name string, width int) ([][]any, error) {
	rows, err := db.Query("SELECT * FROM " + sqlIdentifier(name) + " ORDER BY rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make([][]any, 0)
	for rows.Next() {
		values := make([]any, width)
		pointers := make([]any, width)
		for index := range values {
			pointers[index] = &values[index]
		}
		if err := rows.Scan(pointers...); err != nil {
			return nil, err
		}
		for index, value := range values {
			// Encode integers as text so large record IDs survive JavaScript and Sheets.
			switch number := value.(type) {
			case int64:
				values[index] = strconv.FormatInt(number, 10)
			case []byte:
				values[index] = string(number)
			}
		}
		result = append(result, values)
	}
	return result, rows.Err()
}

type ledgerIDs struct {
	used map[int64]bool
}

func newLedgerIDs(tables map[string]ledgerTable) *ledgerIDs {
	ids := &ledgerIDs{used: make(map[int64]bool)}
	for _, table := range tables {
		for index, column := range table.Columns {
			if column != "uid" && !strings.HasSuffix(column, "_id") {
				continue
			}
			for _, row := range table.Rows {
				if index >= len(row) {
					continue
				}
				if id, err := strconv.ParseInt(fmt.Sprint(row[index]), 10, 64); err == nil {
					ids.used[id] = true
				}
			}
		}
	}
	return ids
}

var ledgerIDMax = new(big.Int).Lsh(big.NewInt(1), 63)

func (g *ledgerIDs) GenerateUuid(_ uuid.UuidType) int64 {
	for {
		random, err := rand.Int(rand.Reader, ledgerIDMax)
		if err != nil {
			panic("platform random generator failed")
		}
		id := random.Int64()
		if id > 0 && !g.used[id] {
			g.used[id] = true
			return id
		}
	}
}

func (g *ledgerIDs) GenerateUuids(kind uuid.UuidType, count uint16) []int64 {
	ids := make([]int64, count)
	for index := range ids {
		ids[index] = g.GenerateUuid(kind)
	}
	return ids
}

func runLedgerSchedules(db *sql.DB, ctx core.Context, now int64) (bool, error) {
	const interval = 15 * time.Minute
	const catchUp = 30 * 24 * time.Hour
	slotSize := int64(interval.Seconds())
	lastCompletedSlot := now/slotSize*slotSize - slotSize

	var checkpoint int64
	if err := db.QueryRow("SELECT COALESCE(MAX(slot), 0) FROM schedule_checkpoint").Scan(&checkpoint); err != nil {
		return false, err
	}
	if checkpoint >= lastCompletedSlot {
		return false, nil
	}
	var active int
	if err := db.QueryRow("SELECT COUNT(*) FROM transaction_template WHERE NOT deleted AND template_type=? AND scheduled_frequency_type>0",
		models.TRANSACTION_TEMPLATE_TYPE_SCHEDULE).Scan(&active); err != nil || active == 0 {
		return false, err
	}

	first := max(checkpoint+slotSize, lastCompletedSlot-int64(catchUp.Seconds())+slotSize)
	if err := services.Transactions.CreateLedgerScheduledTransactions(ctx, first, lastCompletedSlot, interval); err != nil {
		return false, err
	}
	if _, err := db.Exec("DELETE FROM schedule_checkpoint"); err != nil {
		return false, err
	}
	_, err := db.Exec("INSERT INTO schedule_checkpoint (slot) VALUES (?)", lastCompletedSlot)
	return err == nil, err
}
