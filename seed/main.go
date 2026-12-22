package main

import (
	"fmt"
	"log"

	"github.com/buka/fooddelivery/internal/config"
	"github.com/buka/fooddelivery/internal/database"
	"github.com/buka/fooddelivery/internal/models"
	"github.com/buka/fooddelivery/internal/seedgen"
	"gorm.io/gorm"
)

func main() {
	cfg := config.Load()
	db, err := database.Connect(cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("connect: %v", err)
	}
	if err := database.Migrate(db); err != nil {
		log.Fatalf("migrate: %v", err)
	}
	if err := reset(db); err != nil {
		log.Fatalf("reset: %v", err)
	}

	data := seedgen.Generate()
	for i := range data.Restaurants {
		if err := db.Create(&data.Restaurants[i]).Error; err != nil {
			log.Fatalf("restaurant %d: %v", i, err)
		}
	}
	for i := range data.MenuItems {
		if err := db.Create(&data.MenuItems[i]).Error; err != nil {
			log.Fatalf("menu item %d: %v", i, err)
		}
	}
	for i := range data.Customers {
		if err := db.Create(&data.Customers[i]).Error; err != nil {
			log.Fatalf("customer %d: %v", i, err)
		}
	}
	for i := range data.Orders {
		if err := db.Omit("Items").Create(&data.Orders[i]).Error; err != nil {
			log.Fatalf("order %d: %v", i, err)
		}
		for j := range data.Orders[i].Items {
			item := data.Orders[i].Items[j]
			item.OrderID = data.Orders[i].ID
			if err := db.Create(&item).Error; err != nil {
				log.Fatalf("order item %s: %v", item.ID, err)
			}
		}
	}

	fmt.Printf("seeded %d restaurants, %d menu items, %d customers, %d orders\n",
		len(data.Restaurants), len(data.MenuItems), len(data.Customers), len(data.Orders))
}

func reset(db *gorm.DB) error {
	mods := []interface{}{&models.OrderItem{}, &models.Order{}, &models.MenuItem{}, &models.Customer{}, &models.Restaurant{}}
	for _, m := range mods {
		if err := db.Session(&gorm.Session{AllowGlobalUpdate: true}).Unscoped().Delete(m).Error; err != nil {
			return err
		}
	}
	return db.Exec("TRUNCATE order_items, orders, menu_items, customers, restaurants CASCADE").Error
}
