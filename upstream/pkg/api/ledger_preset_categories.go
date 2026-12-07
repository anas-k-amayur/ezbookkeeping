package api

import (
	"strings"

	"github.com/gin-gonic/gin/binding"

	"github.com/mayswind/ezbookkeeping/pkg/core"
	"github.com/mayswind/ezbookkeeping/pkg/errs"
	"github.com/mayswind/ezbookkeeping/pkg/models"
)

type presetCategoryKey struct {
	categoryType models.TransactionCategoryType
	name         string
}

type presetCategoryGroup struct {
	existing *models.TransactionCategory
	newRoot  *models.TransactionCategoryCreateWithSubCategories
	children map[string]bool
	maxOrder int32
}

func presetCategoryName(name string) string {
	return strings.ToLower(strings.TrimSpace(name))
}

func (a *TransactionCategoriesApi) mergeLedgerPresetCategories(c *core.WebContext, uid int64, request *models.TransactionCategoryCreateBatchRequest) ([]*models.TransactionCategory, error) {
	existing, err := a.categories.GetAllCategoriesByUid(c, uid, 0, -1)
	if err != nil {
		return nil, err
	}

	groups := make(map[presetCategoryKey]*presetCategoryGroup)
	groupsByID := make(map[int64]*presetCategoryGroup)
	for _, category := range existing {
		if category.ParentCategoryId != models.LevelOneTransactionCategoryParentId {
			continue
		}
		key := presetCategoryKey{category.Type, presetCategoryName(category.Name)}
		if groups[key] == nil {
			group := &presetCategoryGroup{existing: category, children: make(map[string]bool)}
			groups[key] = group
			groupsByID[category.CategoryId] = group
		}
	}
	for _, category := range existing {
		if group := groupsByID[category.ParentCategoryId]; group != nil {
			group.children[presetCategoryName(category.Name)] = true
			group.maxOrder = max(group.maxOrder, category.DisplayOrder)
		}
	}

	var pending models.TransactionCategoryCreateBatchRequest
	var newChildren []*models.TransactionCategory
	changedParents := make(map[int64]*models.TransactionCategory)
	for _, preset := range request.Categories {
		if preset == nil || preset.Type < models.CATEGORY_TYPE_INCOME || preset.Type > models.CATEGORY_TYPE_TRANSFER ||
			binding.Validator.ValidateStruct(preset) != nil {
			return nil, errs.ErrParameterInvalid
		}

		key := presetCategoryKey{preset.Type, presetCategoryName(preset.Name)}
		group := groups[key]
		if group == nil {
			root := *preset
			root.SubCategories = nil
			group = &presetCategoryGroup{newRoot: &root, children: make(map[string]bool)}
			groups[key] = group
			pending.Categories = append(pending.Categories, &root)
		}

		for _, child := range preset.SubCategories {
			if child == nil || child.Type != preset.Type || binding.Validator.ValidateStruct(child) != nil {
				return nil, errs.ErrParameterInvalid
			}
			name := presetCategoryName(child.Name)
			if group.children[name] {
				continue
			}
			group.children[name] = true

			if group.existing == nil {
				group.newRoot.SubCategories = append(group.newRoot.SubCategories, child)
				continue
			}
			group.maxOrder++
			category := a.createNewCategoryModel(uid, child, group.maxOrder)
			category.ParentCategoryId = group.existing.CategoryId
			newChildren = append(newChildren, category)
			changedParents[group.existing.CategoryId] = group.existing
		}
	}

	categories, err := a.createBatchCategories(c, uid, &pending, newChildren)
	if err != nil {
		return nil, err
	}
	for _, parent := range changedParents {
		categories = append(categories, parent)
	}
	return categories, nil
}
