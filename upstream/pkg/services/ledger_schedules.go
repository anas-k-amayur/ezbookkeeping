package services

import (
	"time"

	"github.com/mayswind/ezbookkeeping/pkg/core"
	"github.com/mayswind/ezbookkeeping/pkg/errs"
	"github.com/mayswind/ezbookkeeping/pkg/models"
	"github.com/mayswind/ezbookkeeping/pkg/utils"
)

// CreateLedgerScheduledTransactions catches up completed scheduler intervals
// from the shared checkpoint using the upstream template and posting logic.
func (s *TransactionService) CreateLedgerScheduledTransactions(c core.Context, first, last int64, interval time.Duration) error {
	const day = int64(24 * 60 * 60)
	slotSize := int64(interval.Seconds())
	var templates []*models.TransactionTemplate
	for i := 0; i < s.UserDataDBCount(); i++ {
		var batch []*models.TransactionTemplate
		err := s.UserDataDBByIndex(i).NewSession(c).Where("deleted=? AND template_type=? AND scheduled_frequency_type>?",
			false, models.TRANSACTION_TEMPLATE_TYPE_SCHEDULE, models.TRANSACTION_SCHEDULE_FREQUENCY_TYPE_DISABLED).Find(&batch)
		if err != nil {
			return err
		}
		templates = append(templates, batch...)
	}

	// An offset change may move the final UTC time across the reference day.
	for midnight := first/day*day - day; midnight <= last/day*day+day; midnight += day {
		for _, template := range templates {
			slot := midnight + int64(template.ScheduledAt)*60/slotSize*slotSize
			transaction, tagIDs := s.createTransactionByScheduledTransactionTemplate(c, template, time.Unix(slot, 0).UTC(), midnight)
			if transaction == nil {
				continue
			}
			due := utils.GetUnixTimeFromTransactionTime(transaction.TransactionTime)
			if due <= template.CreatedUnixTime || due < first || due >= last+slotSize {
				continue
			}
			if err := s.CreateTransaction(c, transaction, tagIDs, nil); err != nil && !errs.IsCustomError(err) {
				return err
			}
		}
	}
	return nil
}
